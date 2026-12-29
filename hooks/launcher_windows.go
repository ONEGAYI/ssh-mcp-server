//go:build windows

// Optional Windows x64 PreToolUse launcher. No command, arguments or SSH
// credentials cross the pipe. The trusted Node hook owns the cold path.
package main

import (
	"bytes"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync/atomic"
	"syscall"
	"time"
	"unicode"
	"unicode/utf16"
	"unsafe"
)

var buildVersion string // set by the package builder

type lease struct {
	Host, Home, StateDir, Version, Exe, Endpoint, Key string
	Pid                                               uint32
}

func processSID(handle syscall.Handle) string {
	var token syscall.Token
	if syscall.OpenProcessToken(handle, syscall.TOKEN_QUERY, &token) != nil {
		return ""
	}
	defer token.Close()
	user, err := token.GetTokenUser()
	if err != nil {
		return ""
	}
	sid, _ := user.User.Sid.String()
	return sid
}

// Authenticate the peer before disclosing even the reduced event. Never
// connect to a remote machine or allow a pipe server to impersonate us.
func connect(l lease, sid string) *os.File {
	const prefix = "\\\\.\\pipe\\ssh-mcp-hook-"
	if !strings.HasPrefix(l.Endpoint, prefix) || len(l.Endpoint) != len(prefix)+36 ||
		strings.Trim(l.Endpoint[len(prefix):], "0123456789abcdef-") != "" {
		return nil
	}
	name, err := syscall.UTF16PtrFromString(l.Endpoint)
	if err != nil {
		return nil
	}
	const securityIdentification = 0x100000 | 0x10000 // SQOS_PRESENT | IDENTIFICATION
	h, err := syscall.CreateFile(name, syscall.GENERIC_READ|syscall.GENERIC_WRITE, 0, nil, syscall.OPEN_EXISTING, securityIdentification, 0)
	if err != nil {
		return nil
	}
	var pid uint32
	query := syscall.NewLazyDLL("kernel32.dll").NewProc("GetNamedPipeServerProcessId")
	ok, _, _ := query.Call(uintptr(h), uintptr(unsafe.Pointer(&pid)))
	if ok == 0 || pid != l.Pid {
		syscall.CloseHandle(h)
		return nil
	}
	const queryLimitedInformation = 0x1000
	server, err := syscall.OpenProcess(queryLimitedInformation, false, pid)
	if err != nil {
		syscall.CloseHandle(h)
		return nil
	}
	defer syscall.CloseHandle(server)
	if processSID(server) != sid {
		syscall.CloseHandle(h)
		return nil
	}
	return os.NewFile(uintptr(h), l.Endpoint)
}

// Match String.trim and the JS UTF-16 intent limit, not UTF-8 byte length.
func commandFields(args map[string]json.RawMessage) bool {
	for _, key := range []string{"command", "intent"} {
		var field string
		if json.Unmarshal(args[key], &field) != nil || strings.TrimFunc(field, func(r rune) bool {
			return r == '\uFEFF' || (r != '\u0085' && unicode.IsSpace(r))
		}) == "" {
			return false
		}
		if key == "intent" && (len(field) > 1500 || len(utf16.Encode([]rune(field))) > 500) {
			return false
		}
	}
	return true
}

// Only the launcher sees the batch. Send one identity frame or let Node
// process the whole original event, never a subset of its commands.
func canWarmBash(host string, raw json.RawMessage) bool {
	var args map[string]json.RawMessage
	if json.Unmarshal(raw, &args) != nil {
		return false
	}
	commands, batch := args["commands"]
	if !batch {
		return host == "codex" || commandFields(args)
	}
	var items []json.RawMessage
	if args["intent"] != nil || args["command"] != nil ||
		json.Unmarshal(commands, &items) != nil || len(items) < 1 || len(items) > 4 {
		return false
	}
	for _, item := range items {
		var fields map[string]json.RawMessage
		if json.Unmarshal(item, &fields) != nil || len(fields) != 2 || !commandFields(fields) {
			return false
		}
	}
	return true
}

// Keep only fields consumed by the host-specific validators. Anything
// outside the narrow supported subset goes through the original handler.
func metadata(host string, data []byte) []byte {
	var input map[string]json.RawMessage
	if json.Unmarshal(data, &input) != nil {
		return nil
	}
	event := make(map[string]string)
	fields := []string{"hook_event_name", "tool_name", "cwd", "session_id"}
	if host == "codex" {
		fields = append(fields, "turn_id", "tool_use_id")
	}
	for _, key := range fields {
		var s string
		if json.Unmarshal(input[key], &s) != nil || s == "" || strings.ContainsRune(s, '\uFFFD') {
			return nil
		}
		event[key] = s
	}
	if event["hook_event_name"] != "PreToolUse" || !filepath.IsAbs(event["cwd"]) {
		return nil
	}
	tool := event["tool_name"]
	if host == "codex" {
		if tool != "mcp__ssh_mcp_workspace__remote_bash" && tool != "mcp__ssh_mcp_workspace__remote_ack" {
			return nil
		}
	} else if tool != "mcp__plugin_ssh-mcp-server_ssh-mcp-workspace__remote_bash" {
		return nil
	}
	if tool != "mcp__ssh_mcp_workspace__remote_ack" && !canWarmBash(host, input["tool_input"]) {
		return nil
	}
	body, err := json.Marshal(event)
	if err != nil || len(body) > 32000 {
		return nil
	}
	return body
}

func tryResident(host, exe string, body []byte, gate *atomic.Bool) string {
	home := os.Getenv("USERPROFILE")
	if !filepath.IsAbs(home) {
		return "cold"
	}
	state := os.Getenv("SSH_MCP_SERVICE_STATE_DIR")
	if state == "" {
		state = filepath.Join(home, ".ssh-mcp-agent", "service")
	}
	if host == "codex" {
		home = os.Getenv("CODEX_HOME")
		if home == "" {
			home = filepath.Join(os.Getenv("USERPROFILE"), ".codex")
		}
	}
	if !filepath.IsAbs(home) || !filepath.IsAbs(state) {
		return "cold"
	}
	handle, err := syscall.GetCurrentProcess()
	if err != nil {
		return "cold"
	}
	sid := processSID(handle)
	if sid == "" {
		return "cold"
	}
	base := filepath.Join(home, ".ssh-mcp-hook-v1-"+sid)
	entries, _ := os.ReadDir(base)
	for _, entry := range entries {
		if !entry.IsDir() || !strings.HasPrefix(entry.Name(), host+"-") {
			continue
		}
		path := filepath.Join(base, entry.Name(), "lease.json")
		info, err := os.Lstat(path)
		if err != nil || !info.Mode().IsRegular() || info.Size() > 32768 {
			continue
		}
		raw, err := os.ReadFile(path)
		var l lease
		if err != nil || json.Unmarshal(raw, &l) != nil || l.Host != host || l.Version != buildVersion ||
			l.Exe != exe || l.StateDir != filepath.Clean(state) || l.Home != filepath.Clean(home) {
			continue
		}
		key, err := hex.DecodeString(l.Key)
		if err != nil || len(key) != 32 {
			continue
		}
		pipe := connect(l, sid)
		if pipe == nil {
			continue
		}
		defer pipe.Close()
		var nonce [32]byte
		if _, err := io.ReadFull(pipe, nonce[:]); err != nil {
			return "cold"
		}
		mac := hmac.New(sha256.New, key)
		mac.Write(nonce[:])
		mac.Write(body)
		frame := append([]byte(hex.EncodeToString(mac.Sum(nil))+" "), body...)
		// Either the timeout handed this call to Node or this pipe owns
		// the only send. A late challenge must never cause a second send.
		if !gate.CompareAndSwap(false, true) {
			return "cold"
		}
		if _, err := pipe.Write(append(frame, '\n')); err != nil {
			return "unconfirmed"
		}
		// No retry once a registration may have been issued. Only an
		// explicit pre-dispatch decline permits the cold hook to run.
		var reply [1]byte
		if _, err := io.ReadFull(pipe, reply[:]); err != nil {
			return "unconfirmed"
		}
		switch reply[0] {
		case '1':
			return "resident"
		case '0':
			return "cold"
		default:
			return "unconfirmed"
		}
	}
	return "cold"
}

func main() {
	// No PID argument: report only the invoking service's own Windows
	// creation FILETIME, in the same 100 ns ticks as ToFileTimeUtc().
	if len(os.Args) == 2 && os.Args[1] == "parent-start" {
		const queryLimitedInformation = 0x1000
		parent, err := syscall.OpenProcess(queryLimitedInformation, false, uint32(os.Getppid()))
		if err != nil {
			return
		}
		defer syscall.CloseHandle(parent)
		var created, exited, kernel, user syscall.Filetime
		if syscall.GetProcessTimes(parent, &created, &exited, &kernel, &user) == nil {
			ticks := uint64(created.HighDateTime)<<32 | uint64(created.LowDateTime)
			os.Stdout.WriteString(strconv.FormatUint(ticks, 10))
		}
		return
	}
	if len(os.Args) != 2 || (os.Args[1] != "codex" && os.Args[1] != "zcode") {
		return
	}
	host := os.Args[1]
	max := int64(1024 * 1024)
	if host == "codex" {
		max *= 8
	}
	raw, err := io.ReadAll(io.LimitReader(os.Stdin, max+1))
	if err != nil {
		return
	}
	// This is a byte budget for the fast path only. In particular, the
	// original Codex handler limits decoded UTF-16 units, not UTF-8 bytes.
	overflow := int64(len(raw)) > max
	exe, err := os.Executable()
	if err != nil {
		return
	}
	route := "cold"
	var body []byte
	if !overflow {
		body = metadata(host, raw)
	}
	if body != nil {
		var gate atomic.Bool
		result := make(chan string, 1)
		go func() { result <- tryResident(host, exe, body, &gate) }()
		select {
		case route = <-result:
		case <-time.After(2 * time.Second):
			if !gate.CompareAndSwap(false, true) {
				route = "unconfirmed"
			}
		}
	}
	if os.Getenv("SSH_MCP_PERF_TRACE") == "1" {
		os.Stderr.WriteString("HOOK_PATH " + route + "\n")
	}
	if route == "cold" {
		cli := filepath.Dir(exe)
		args := []string{filepath.Join(cli, "codex-pretool.js")}
		if host == "zcode" {
			args = []string{filepath.Join(cli, "..", "..", "hooks", "entry.mjs"), "pre-tool-use"}
		}
		cmd := exec.Command("node", args...)
		cmd.Stdin, cmd.Stdout, cmd.Stderr = io.MultiReader(bytes.NewReader(raw), os.Stdin), os.Stdout, os.Stderr
		cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
		if cmd.Run() != nil {
			os.Stderr.WriteString("SSH MCP: PreToolUse registration unavailable.\n")
		}
		return
	}
	if route == "unconfirmed" {
		os.Stderr.WriteString("SSH MCP: PreToolUse result unconfirmed.\n")
	}
	os.Stdout.WriteString("{}\n")
}
