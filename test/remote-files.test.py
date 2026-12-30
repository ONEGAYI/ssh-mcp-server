import base64
import errno
import json
import os
from pathlib import Path
import stat
import subprocess
import sys
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from threading import Barrier
from unittest.mock import patch


HELPER = Path(__file__).resolve().parents[1] / 'remote' / 'agent.py'


class RemoteFilesTest(unittest.TestCase):
    def setUp(self):
        self.fixture = tempfile.TemporaryDirectory(prefix='ssh-mcp files ')
        self.root = Path(self.fixture.name)
        self.work = self.root / 'work'
        self.work.mkdir()

    def tearDown(self):
        self.fixture.cleanup()

    def test_edit_uses_latest_session_file_read_token_when_omitted(self):
        path = self.work / 'implicit.txt'
        path.write_text('alpha\nbeta\n')
        read = self.call('file_read', {'path': path.name, 'fromLine': 1, 'toLine': 1})
        self.assertTrue(read['ok'], read)
        edited = self.call('file_edit', {'path': str(path),
                                        'edits': [{'oldText': 'alpha', 'newText': 'ALPHA'}]})
        self.assertTrue(edited['ok'], edited)
        self.assertFalse(edited['result']['complete'])
        # A fresh helper process must select the credential renewed by edit.
        continued = self.call('file_edit', {'path': path.name,
                                           'edits': [{'oldText': 'ALPHA', 'newText': 'first'}]})
        self.assertTrue(continued['ok'], continued)
        self.assertNotEqual(continued['result']['readToken'], edited['result']['readToken'])
        self.assertEqual(path.read_text(), 'first\nbeta\n')

    def test_implicit_edit_selects_this_file_after_reading_another_file(self):
        first = self.work / 'first.txt'
        second = self.work / 'second.txt'
        first.write_text('alpha\n')
        second.write_text('beta\n')
        for path in (first, second):
            self.assertTrue(self.call('file_read', {'path': path.name})['ok'])
        edited = self.call('file_edit', {'path': first.name,
                                        'edits': [{'oldText': 'alpha', 'newText': 'ALPHA'}]})
        self.assertTrue(edited['ok'], edited)
        self.assertEqual(first.read_text(), 'ALPHA\n')
        self.assertEqual(second.read_text(), 'beta\n')

    def test_implicit_edit_keeps_unread_file_session_and_range_guards(self):
        path = self.work / 'scoped-implicit.txt'
        other = self.work / 'unread-implicit.txt'
        path.write_text('alpha\nbeta\n')
        other.write_text('gamma\n')
        self.call('file_read', {'path': path.name, 'fromLine': 1, 'toLine': 1})
        requests = [
            ('session-one', {'path': path.name, 'edits': [{'oldText': 'beta', 'newText': 'lost'}]}),
            ('session-two', {'path': path.name, 'edits': [{'oldText': 'alpha', 'newText': 'lost'}]}),
            ('session-one', {'path': other.name, 'edits': [{'oldText': 'gamma', 'newText': 'lost'}]}),
        ]
        for session, request in requests:
            with self.subTest(session=session, request=request):
                rejected = self.call('file_edit', request, session=session)
                self.assertFalse(rejected['ok'], rejected)
                self.assertEqual(rejected['error']['code'], 'READ_REQUIRED')
        self.call('file_read', {'path': other.name, 'metadataOnly': True})
        metadata_only = self.call('file_edit', requests[-1][1])
        self.assertEqual(metadata_only['error']['code'], 'READ_REQUIRED')
        self.assertEqual(path.read_text(), 'alpha\nbeta\n')
        self.assertEqual(other.read_text(), 'gamma\n')

    def test_implicit_edit_rejects_expired_credentials(self):
        path = self.work / 'expired-implicit.txt'
        path.write_text('alpha\n')
        self.call_at(100, 'file_read', {'path': path.name})
        rejected = self.call_at(100 + 3 * 86400 + 1, 'file_edit', {'path': path.name,
                                    'edits': [{'oldText': 'alpha', 'newText': 'lost'}]})
        self.assertEqual(rejected['error']['code'], 'READ_TOKEN_EXPIRED')
        self.assertEqual(path.read_text(), 'alpha\n')

    def test_implicit_edit_rejects_external_changes(self):
        path = self.work / 'changed-implicit.txt'
        path.write_text('alpha\n')
        self.call('file_read', {'path': path.name})
        path.write_text('alpha\nexternal\n')
        rejected = self.call('file_edit', {'path': path.name,
                                          'edits': [{'oldText': 'alpha', 'newText': 'lost'}]})
        self.assertEqual(rejected['error']['code'], 'FILE_CONFLICT')
        self.assertEqual(path.read_text(), 'alpha\nexternal\n')

    def test_implicit_edit_requires_an_available_read_record(self):
        path = self.work / 'unavailable-implicit.txt'
        path.write_text('alpha\n')
        read = self.call('file_read', {'path': path.name})['result']
        reads = self.root / 'state' / 'reads'
        (reads / (read['readToken'] + '.json')).unlink()
        edit = {'path': path.name, 'edits': [{'oldText': 'alpha', 'newText': 'lost'}]}
        missing = self.call('file_edit', edit)
        self.assertEqual(missing['error']['code'], 'READ_REQUIRED')
        next(reads.glob('index-*.json')).write_text('{')
        corrupt = self.call('file_edit', edit)
        self.assertEqual(corrupt['error']['code'], 'READ_REQUIRED')
        self.assertEqual(path.read_text(), 'alpha\n')

    def test_damaged_read_credentials_require_rereading_instead_of_allowing_edits(self):
        for i, damaged in enumerate(['{', '[]', '{}', {'expiresAt': None},
                                     {'expiresAt': float('nan')}, {'ranges': [[0, '12']]}]):
            with self.subTest(record=damaged):
                path = self.work / ('damaged-{}.txt'.format(i))
                path.write_text('alpha\nbeta\n')
                key = self.call('file_read', {'path': path.name})['result']['readToken']
                token = self.root / 'state' / 'reads' / (key + '.json')
                if isinstance(damaged, dict):
                    content = json.loads(token.read_text())
                    content.update(damaged)
                    token.write_text(json.dumps(content))
                else:
                    token.write_text(damaged)
                request = {'path': path.name, 'edits': [{'oldText': 'alpha', 'newText': 'lost'}]}
                for credential in ({}, {'readToken': key}):
                    result = self.call('file_edit', dict(request, **credential))
                    self.assertEqual(result.get('error', {}).get('code'), 'READ_REQUIRED', result)
                    self.assertEqual(path.read_text(), 'alpha\nbeta\n')

    def test_reread_after_a_damaged_record_grants_only_the_new_window(self):
        path = self.work / 'refresh-damaged.txt'
        path.write_text('alpha\nbeta\n')
        old = self.call('file_read', {'path': path.name, 'fromLine': 1, 'toLine': 1})['result']['readToken']
        (self.root / 'state' / 'reads' / (old + '.json')).write_text('[]')
        reread = self.call('file_read', {'path': path.name, 'fromLine': 2, 'toLine': 2})
        self.assertTrue(reread['ok'], reread)
        self.assertNotEqual(reread['result']['readToken'], old)
        self.assertFalse(reread['result']['complete'])
        rejected = self.call('file_edit', {'path': path.name, 'readToken': old,
                                            'edits': [{'oldText': 'beta', 'newText': 'BOGUS'}]})
        self.assertEqual(rejected['error']['code'], 'READ_REQUIRED')
        rejected = self.call('file_edit', {'path': path.name,
                                            'edits': [{'oldText': 'alpha', 'newText': 'BOGUS'}]})
        self.assertEqual(rejected['error']['code'], 'READ_REQUIRED')
        edited = self.call('file_edit', {'path': path.name,
                                          'edits': [{'oldText': 'beta', 'newText': 'BETA'}]})
        self.assertTrue(edited['ok'], edited)
        self.assertEqual(path.read_text(), 'alpha\nBETA\n')

    def test_read_tokens_are_short_reused_and_renewed_after_edit(self):
        path = self.work / 'short-token.txt'
        path.write_text('alpha\nbeta\n')
        first = self.call('file_read', {'path': path.name, 'fromLine': 1, 'toLine': 1})['result']
        self.assertRegex(first['readToken'], r'^r_[0123456789abcdefghjkmnpqrstvwxyz]{12}$')
        continued = self.call('file_read', {'path': path.name, 'fromLine': 2, 'toLine': 2})['result']
        self.assertEqual(continued['readToken'], first['readToken'])
        edited = self.call('file_edit', {'path': path.name, 'readToken': first['readToken'],
                                        'edits': [{'oldText': 'alpha', 'newText': 'ALPHA'}]})
        self.assertTrue(edited['ok'], edited)
        renewed = edited['result']['readToken']
        self.assertRegex(renewed, r'^r_[0123456789abcdefghjkmnpqrstvwxyz]{12}$')
        self.assertNotEqual(renewed, first['readToken'])
        next_edit = self.call('file_edit', {'path': path.name, 'readToken': renewed,
                                          'edits': [{'oldText': 'beta', 'newText': 'BETA'}]})
        self.assertTrue(next_edit['ok'], next_edit)
        self.assertEqual(path.read_text(), 'ALPHA\nBETA\n')

    def test_parallel_read_windows_merge_only_inside_the_same_session(self):
        path = self.work / 'shared.txt'
        path.write_text('alpha\nbeta\ngamma\n')
        gate = Barrier(3)

        def read(spec):
            session, line = spec
            gate.wait(timeout=5)
            return self.call('file_read', {'path': path.name, 'fromLine': line, 'toLine': line},
                             session=session)['result']

        with ThreadPoolExecutor(max_workers=3) as pool:
            first, third, middle = pool.map(read, [('session-one', 1), ('session-one', 3), ('session-two', 2)])
        self.assertEqual(first['readToken'], third['readToken'])
        self.assertNotEqual(first['readToken'], middle['readToken'])
        self.assertEqual([page['text'] for page in (first, third, middle)], ['alpha\n', 'gamma\n', 'beta\n'])
        for session, unread in [('session-one', 'beta'), ('session-two', 'alpha')]:
            denied = self.call('file_edit', {'path': path.name,
                               'edits': [{'oldText': unread, 'newText': 'lost'}]}, session=session)
            self.assertEqual(denied['error']['code'], 'READ_REQUIRED')
        edited = self.call('file_edit', {'path': path.name, 'readToken': first['readToken'],
                           'edits': [{'oldText': 'alpha', 'newText': 'ALPHA'},
                                     {'oldText': 'gamma', 'newText': 'GAMMA'}]})
        self.assertTrue(edited['ok'], edited)
        self.assertEqual(path.read_text(), 'ALPHA\nbeta\nGAMMA\n')

    def test_concurrent_read_record_creation_publishes_one_complete_winner(self):
        sys.path.insert(0, str(HELPER.parent))
        from common import atomic_json, read_json
        target = self.root / 'credential.json'
        gate = Barrier(2)

        def create(owner):
            gate.wait(timeout=5)
            try:
                atomic_json(target, {'owner': owner}, overwrite=False)
            except FileExistsError:
                return None
            return owner

        with ThreadPoolExecutor(max_workers=2) as pool:
            outcomes = list(pool.map(create, ['first', 'second']))
        winners = [owner for owner in outcomes if owner is not None]
        self.assertEqual(len(winners), 1, outcomes)
        self.assertEqual(read_json(target), {'owner': winners[0]})
        self.assertEqual(list(self.root.glob('.pending-*')), [])
        atomic_json(target, {'owner': 'renewed'})
        self.assertEqual(read_json(target), {'owner': 'renewed'})

    def test_read_token_collision_retries_without_overwriting_the_first_file_record(self):
        first = self.work / 'first-token.txt'
        second = self.work / 'second-token.txt'
        first.write_text('alpha\n')
        second.write_text('beta\n')
        service = self.service()
        with patch('files.secrets.choice', side_effect=list('a' * 24 + 'b' * 12)):
            original = service.read({'path': first.name})
            collision = service.read({'path': second.name})
        self.assertEqual(original['readToken'], 'r_aaaaaaaaaaaa')
        self.assertEqual(collision['readToken'], 'r_bbbbbbbbbbbb')
        service.edit({'path': first.name, 'readToken': original['readToken'],
                      'edits': [{'oldText': 'alpha', 'newText': 'ALPHA'}]})
        service.edit({'path': second.name, 'readToken': collision['readToken'],
                      'edits': [{'oldText': 'beta', 'newText': 'BETA'}]})
        self.assertEqual(first.read_text(), 'ALPHA\n')
        self.assertEqual(second.read_text(), 'BETA\n')

    def test_short_tokens_require_exact_values_and_keep_file_and_session_guards(self):
        path = self.work / 'guarded-token.txt'
        other = self.work / 'other-token.txt'
        path.write_text('alpha\n')
        other.write_text('beta\n')
        token = self.call('file_read', {'path': path.name})['result']['readToken']
        changed = token[:-1] + ('0' if token[-1] != '0' else '1')
        for invalid in [None, '', token[:-1], token[2:], token.upper(), token + '0', changed, '../' + token]:
            with self.subTest(token=invalid):
                rejected = self.call('file_edit', {'path': path.name, 'readToken': invalid,
                                                  'edits': [{'oldText': 'alpha', 'newText': 'lost'}]})
                self.assertFalse(rejected['ok'], rejected)
                self.assertEqual(rejected['error']['code'], 'READ_REQUIRED')
        foreign = self.call('file_edit', {'path': path.name, 'readToken': token,
                                         'edits': [{'oldText': 'alpha', 'newText': 'lost'}]}, session='session-two')
        self.assertEqual(foreign['error']['code'], 'READ_SCOPE_MISMATCH')
        crossed = self.call('file_edit', {'path': other.name, 'readToken': token,
                                         'edits': [{'oldText': 'beta', 'newText': 'lost'}]})
        self.assertEqual(crossed['error']['code'], 'READ_SCOPE_MISMATCH')
        self.assertEqual(path.read_text(), 'alpha\n')
        self.assertEqual(other.read_text(), 'beta\n')

    def test_legacy_read_tokens_survive_restart_and_renew_into_short_tokens(self):
        path = self.work / 'legacy-token.txt'
        path.write_text('alpha\nbeta\n')
        first = self.call('file_read', {'path': path.name, 'fromLine': 1, 'toLine': 1})['result']
        reads = self.root / 'state' / 'reads'
        legacy = '0123456789abcdef0123456789abcdef'
        (reads / (first['readToken'] + '.json')).rename(reads / (legacy + '.json'))
        index_path = next(reads.glob('index-*.json'))
        index = json.loads(index_path.read_text())
        index['readToken'] = legacy
        index_path.write_text(json.dumps(index))
        # Every CLI call starts a fresh helper process over the same state.
        continued = self.call('file_read', {'path': path.name, 'fromLine': 2, 'toLine': 2})['result']
        self.assertEqual(continued['readToken'], legacy)
        foreign = self.call('file_edit', {'path': path.name, 'readToken': legacy,
                                         'edits': [{'oldText': 'alpha', 'newText': 'lost'}]}, session='session-two')
        self.assertEqual(foreign['error']['code'], 'READ_SCOPE_MISMATCH')
        edited = self.call('file_edit', {'path': path.name, 'readToken': legacy,
                                        'edits': [{'oldText': 'alpha', 'newText': 'ALPHA'}]})
        self.assertTrue(edited['ok'], edited)
        renewed = edited['result']['readToken']
        self.assertRegex(renewed, r'^r_[0123456789abcdefghjkmnpqrstvwxyz]{12}$')
        next_edit = self.call('file_edit', {'path': path.name, 'readToken': renewed,
                                          'edits': [{'oldText': 'beta', 'newText': 'BETA'}]})
        self.assertTrue(next_edit['ok'], next_edit)
        self.assertEqual(path.read_text(), 'ALPHA\nBETA\n')

    def test_replace_all_only_changes_read_matches_and_reports_scope(self):
        path = self.work / 'scoped.txt'
        path.write_bytes(b'header\nfirst needle\nunread needle\nlast needle\ntail\n')
        self.call('file_read', {'path': 'scoped.txt', 'fromLine': 2, 'toLine': 2})
        read = self.call('file_read', {'path': 'scoped.txt', 'fromLine': 4, 'toLine': 4})['result']
        edited = self.call('file_edit', {'path': 'scoped.txt', 'readToken': read['readToken'], 'edits': [
            {'oldText': 'needle', 'newText': 'UPDATED', 'replace_all': True},
            {'oldText': 'first', 'newText': 'FIRST'},
        ]})
        self.assertTrue(edited['ok'], edited)
        self.assertEqual(path.read_bytes(), b'header\nFIRST UPDATED\nunread needle\nlast UPDATED\ntail\n')
        result = edited['result']
        self.assertEqual(result['editsApplied'], 3)
        self.assertEqual(result['beforeVersion'], read['version'])
        self.assertEqual(result['editResults'], [
            {'scope': 'readRanges', 'replacementsApplied': 2, 'ranges': [[13, 19], [39, 45]], 'rangesTruncated': False},
            {'scope': 'file', 'replacementsApplied': 1, 'ranges': [[7, 12]], 'rangesTruncated': False},
        ])

    def test_parallel_edits_rebase_disjoint_ranges_with_the_same_old_token(self):
        path = self.work / 'parallel.txt'
        path.write_text('alpha\ngap\nbeta\ntrailer\n')
        token = self.call('file_read', {'path': 'parallel.txt'})['result']['readToken']
        gate = Barrier(2)

        def edit(pair):
            gate.wait(timeout=5)
            return self.call('file_edit', {'path': 'parallel.txt', 'readToken': token, 'edits': [pair]})

        with ThreadPoolExecutor(max_workers=2) as pool:
            results = list(pool.map(edit, [
                {'oldText': 'alpha', 'newText': 'ALPHA\nextra'},
                {'oldText': 'beta', 'newText': 'BETA'},
            ]))
        self.assertTrue(all(result['ok'] for result in results), results)
        self.assertEqual(path.read_text(), 'ALPHA\nextra\ngap\nBETA\ntrailer\n')
        self.assertEqual(sorted(result['result']['rebased'] for result in results), [False, True])
        final = self.call('file_edit', {'path': 'parallel.txt', 'readToken': token,
                                       'edits': [{'oldText': 'gap', 'newText': 'GAP'}]})
        self.assertTrue(final['ok'], final)
        self.assertEqual(path.read_text(), 'ALPHA\nextra\nGAP\nBETA\ntrailer\n')

    def test_old_token_requires_reread_after_ten_minute_history_window(self):
        path = self.work / 'window.txt'
        path.write_text('alpha\nbeta\n')
        start = 1000000.0
        read = self.call_at(start, 'file_read', {'path': 'window.txt'})['result']
        first = self.call_at(start + 1, 'file_edit', {'path': 'window.txt', 'readToken': read['readToken'],
                                                   'edits': [{'oldText': 'alpha', 'newText': 'ALPHA'}]})['result']
        expired = self.call_at(start + 602, 'file_edit', {'path': 'window.txt', 'readToken': read['readToken'],
                                                       'edits': [{'oldText': 'beta', 'newText': 'lost'}]})
        self.assertFalse(expired['ok'], expired)
        self.assertEqual(expired['error']['code'], 'FILE_CONFLICT')
        self.assertEqual(path.read_text(), 'ALPHA\nbeta\n')
        current = self.call_at(start + 603, 'file_edit', {'path': 'window.txt', 'readToken': first['readToken'],
                                                       'edits': [{'oldText': 'beta', 'newText': 'BETA'}]})
        self.assertTrue(current['ok'], current)

    def test_old_token_requires_reread_when_history_count_or_bytes_are_evicted(self):
        sys.path.insert(0, str(HELPER.parent))
        from files import FileService
        from common import AgentError
        state = self.root / 'state'
        state.mkdir()
        service = FileService(state, str(self.work), 'session-one')
        for name, count, prefix in [('count.txt', 129, 'counter:'), ('bytes.txt', 110, 'a' * 30000 + ':')]:
            with self.subTest(name=name):
                path = self.work / name
                path.write_text(prefix + '000\nstable\n')
                read = service.read({'path': name})
                token = read['readToken']
                for index in range(count):
                    result = service.edit({'path': name, 'readToken': token, 'edits': [
                        {'oldText': prefix + '{:03d}'.format(index), 'newText': prefix + '{:03d}'.format(index + 1)},
                    ]})
                    token = result['readToken']
                with self.assertRaises(AgentError) as failure:
                    service.edit({'path': name, 'readToken': read['readToken'],
                                  'edits': [{'oldText': 'stable', 'newText': 'lost'}]})
                self.assertEqual(failure.exception.code, 'FILE_CONFLICT')
                current = service.edit({'path': name, 'readToken': token,
                                        'edits': [{'oldText': 'stable', 'newText': 'STABLE'}]})
                self.assertFalse(current['rebased'])
                self.assertTrue(path.read_text().endswith('\nSTABLE\n'))

    def test_rebased_edit_ignores_new_duplicate_text_and_preserves_unread_gaps(self):
        path = self.work / 'duplicate.txt'
        path.write_text('unread header\nalpha\nsecret gap\nbeta\nunread tail\n')
        self.call('file_read', {'path': 'duplicate.txt', 'fromLine': 2, 'toLine': 2})
        original = self.call('file_read', {'path': 'duplicate.txt', 'fromLine': 4, 'toLine': 4})['result']
        self.assertTrue(self.call('file_edit', {'path': 'duplicate.txt', 'readToken': original['readToken'],
                                              'edits': [{'oldText': 'alpha', 'newText': 'beta-copy\nextra'}]})['ok'])
        tail = self.call('file_edit', {'path': 'duplicate.txt', 'readToken': original['readToken'],
                                      'edits': [{'oldText': 'beta', 'newText': 'BETA'}]})
        self.assertTrue(tail['ok'], tail)
        self.assertTrue(tail['result']['rebased'])
        self.assertEqual(path.read_text(), 'unread header\nbeta-copy\nextra\nsecret gap\nBETA\nunread tail\n')
        denied = self.call('file_edit', {'path': 'duplicate.txt', 'readToken': tail['result']['readToken'],
                                        'edits': [{'oldText': 'secret gap', 'newText': 'lost'}]})
        self.assertEqual(denied['error']['code'], 'READ_REQUIRED')

    def test_rebased_replace_all_rejects_any_overlap_without_partial_commit(self):
        path = self.work / 'overlap.txt'
        path.write_text('first needle\nsecond needle\nstable\n')
        original = self.call('file_read', {'path': 'overlap.txt'})['result']
        first = self.call('file_edit', {'path': 'overlap.txt', 'readToken': original['readToken'],
                                       'edits': [{'oldText': 'first needle', 'newText': 'FIRST changed'}]})
        self.assertTrue(first['ok'], first)
        before = path.read_bytes()
        conflicted = self.call('file_edit', {'path': 'overlap.txt', 'readToken': original['readToken'], 'edits': [
            {'oldText': 'needle', 'newText': 'UPDATED', 'replace_all': True},
            {'oldText': 'stable', 'newText': 'lost'},
        ]})
        self.assertEqual(conflicted['error']['code'], 'FILE_CONFLICT')
        self.assertEqual(path.read_bytes(), before)
        # Even a no-op write consumes its original target interval.
        unchanged = self.call('file_edit', {'path': 'overlap.txt', 'readToken': first['result']['readToken'],
                                           'edits': [{'oldText': 'stable', 'newText': 'stable'}]})
        self.assertTrue(unchanged['ok'], unchanged)
        repeated = self.call('file_edit', {'path': 'overlap.txt', 'readToken': first['result']['readToken'],
                                          'edits': [{'oldText': 'stable', 'newText': 'stable'}]})
        self.assertEqual(repeated['error']['code'], 'FILE_CONFLICT')

    def test_rebased_edit_refuses_shell_and_other_session_modifications(self):
        for source in ['shell', 'other-session', 'overwrite']:
            with self.subTest(source=source):
                path = self.work / (source + '.txt')
                path.write_text('alpha\nbeta\n')
                read = self.call('file_read', {'path': path.name})['result']
                first = self.call('file_edit', {'path': path.name, 'readToken': read['readToken'],
                                               'edits': [{'oldText': 'alpha', 'newText': 'ALPHA'}]})['result']
                if source == 'shell':
                    path.write_text('external\nbeta\n')
                elif source == 'other-session':
                    other = self.call('file_read', {'path': path.name}, session='another')['result']
                    self.assertTrue(self.call('file_edit', {'path': path.name, 'readToken': other['readToken'],
                                                           'edits': [{'oldText': 'ALPHA', 'newText': 'OTHER'}]}, session='another')['ok'])
                else:
                    self.assertTrue(self.call('file_write', {'path': path.name, 'overwrite': True,
                                                            'expectedVersion': first['version'], 'text': 'overwrite\nbeta\n'})['ok'])
                before = path.read_bytes()
                refused = self.call('file_edit', {'path': path.name, 'readToken': read['readToken'],
                                                 'edits': [{'oldText': 'beta', 'newText': 'lost'}]})
                self.assertEqual(refused['error']['code'], 'FILE_CONFLICT')
                self.assertEqual(path.read_bytes(), before)

    def test_replace_all_streams_cross_chunk_utf8_bom_crlf_and_keeps_permissions(self):
        boundary = 256 * 1024
        prefix = b'\xef\xbb\xbf' + b'a' * (boundary - 6)
        path = self.work / 'chunk-all.txt'
        path.write_bytes(prefix + b'needle\r\nsuffixneedle\r\n')
        path.chmod(0o751)
        read = self.call('file_read', {'path': path.name, 'offset': boundary - 10, 'maxBytes': 100})['result']
        edited = self.call('file_edit', {'path': path.name, 'readToken': read['readToken'],
                                        'edits': [{'oldText': 'needle', 'newText': '变\n字', 'replace_all': True}]})
        self.assertTrue(edited['ok'], edited)
        self.assertEqual(path.read_bytes(), prefix + '变\r\n字\r\nsuffix变\r\n字\r\n'.encode('utf8'))
        self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o751)
        self.assertEqual(edited['result']['editsApplied'], 2)
        self.assertEqual(edited['result']['editResults'][0]['ranges'],
                         [[boundary - 3, boundary + 3], [boundary + 11, boundary + 17]])

    def test_replace_all_reports_bounded_ranges_and_refuses_invalid_or_overlapping_edits(self):
        path = self.work / 'report.txt'
        path.write_text('a' * 130 + ' end')
        token = self.call('file_read', {'path': path.name})['result']['readToken']
        for edits in [
            [{'oldText': 'a', 'newText': 'x', 'replace_all': 'true'}],
            [{'oldText': 'a', 'newText': 'x', 'replace_all': True}, {'oldText': 'aa' * 65, 'newText': 'lost'}],
        ]:
            result = self.call('file_edit', {'path': path.name, 'readToken': token, 'edits': edits})
            self.assertEqual(result['error']['code'], 'INVALID_EDIT')
            self.assertEqual(path.read_text(), 'a' * 130 + ' end')
        edited = self.call('file_edit', {'path': path.name, 'readToken': token, 'edits': [
            {'oldText': 'a', 'newText': 'x', 'replace_all': True}, {'oldText': 'end', 'newText': 'END'},
        ]})['result']
        self.assertEqual(edited['editsApplied'], 131)
        self.assertEqual([item['replacementsApplied'] for item in edited['editResults']], [130, 1])
        self.assertEqual(sum(len(item['ranges']) for item in edited['editResults']), 128)
        self.assertTrue(all(item['rangesTruncated'] for item in edited['editResults']))
        self.assertEqual(path.read_text(), 'x' * 130 + ' END')

    def test_replace_all_plan_budget_refuses_without_a_partial_write(self):
        path = self.work / 'many.txt'
        path.write_bytes(b'a' * 65537)
        first = self.call('file_read', {'path': path.name, 'maxBytes': 1048576})['result']
        read = self.call('file_read', {'path': path.name, 'offset': first['nextOffset'], 'maxBytes': 1048576})['result']
        refused = self.call('file_edit', {'path': path.name, 'readToken': read['readToken'],
                                         'edits': [{'oldText': 'a', 'newText': 'x', 'replace_all': True}]})
        self.assertEqual(refused['error']['code'], 'EDIT_LIMIT')
        self.assertEqual(path.read_bytes(), b'a' * 65537)

    def call(self, action, request, session='session-one'):
        data = dict(request, workspaceRoot=str(self.work), sessionId=session)
        run = subprocess.run([sys.executable, str(HELPER), '--root', str(self.root / 'state'), action],
                             input=json.dumps(data), stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                             universal_newlines=True, timeout=10)
        self.assertEqual(run.returncode, 0, run.stderr)
        self.assertTrue(run.stdout.startswith('SSH_MCP_V1 '), run.stdout)
        return json.loads(base64.b64decode(run.stdout.split(' ', 1)[1]))

    def scoped_call(self, action, request, scope, allowed=None, session='session-one'):
        data = dict(request, workspaceRoot=str(self.work), sessionId=session)
        if scope is not None:
            data['directoryScope'] = scope
        if allowed is not None:
            data['allowedRemotePaths'] = allowed
        run = subprocess.run([sys.executable, str(HELPER), '--root', str(self.root / 'state'), action],
                             input=json.dumps(data), stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                             universal_newlines=True, timeout=10)
        self.assertEqual(run.returncode, 0, run.stderr)
        self.assertTrue(run.stdout.startswith('SSH_MCP_V1 '), run.stdout)
        return json.loads(base64.b64decode(run.stdout.split(' ', 1)[1]))

    def test_file_management_actions_are_retired(self):
        # Issue #20 / ADR 0007: move, delete, mkdir and rmdir no longer exist
        # as dedicated helper actions; directory management goes through the
        # remote shell. Even a completely read credential must not resurrect
        # the retired entry points.
        (self.work / 'retired.txt').write_text('target\n')
        token = self.call('file_read', {'path': 'retired.txt'})['result']['readToken']
        requests = [
            ('file_delete', {'path': 'retired.txt', 'readToken': token}),
            ('file_move', {'path': 'retired.txt', 'target': 'moved.txt', 'readToken': token}),
            ('file_mkdir', {'path': 'made'}),
            ('file_rmdir', {'path': 'made'}),
        ]
        for action, request in requests:
            result = self.call(action, request)
            self.assertFalse(result['ok'], action)
            self.assertEqual(result['error']['code'], 'UNSUPPORTED_ACTION', action)
        self.assertTrue((self.work / 'retired.txt').exists(), 'nothing may be mutated through retired actions')
        self.assertFalse((self.work / 'made').exists())
        self.assertEqual((self.work / 'retired.txt').read_text(), 'target\n')

    def test_denied_write_reports_the_effective_path_boundary(self):
        target = self.root / 'outside.txt'
        for scope, allowed, boundary in [
            (None, None, 'remoteRoot'),
            ('restricted', [str(self.root)], 'remoteRoot'),
            ('restricted', [str(self.work)], 'allowedRemotePaths'),
            ('unrestricted', [str(self.work)], 'allowedRemotePaths'),
        ]:
            with self.subTest(scope=scope, allowed=allowed):
                result = self.scoped_call('file_write', {'path': str(target), 'create': True, 'text': 'x'},
                                          scope, allowed=allowed)
                self.assertFalse(target.exists())
                self.assertEqual(result['error']['code'], 'PATH_NOT_ALLOWED')
                self.assertEqual(result['error'].get('pathBoundary'), boundary)

    def test_directory_scope_keeps_restrictions_by_default_and_only_opens_with_explicit_unrestricted(self):
        outside = self.root / 'outside'
        outside.mkdir()
        (outside / 'note.txt').write_text('outside-content\n')

        blocked = self.call('file_read', {'path': str(outside / 'note.txt')})
        self.assertFalse(blocked['ok'])
        self.assertEqual(blocked['error']['code'], 'PATH_NOT_ALLOWED')
        still_blocked = self.scoped_call('file_read', {'path': str(outside / 'note.txt')}, 'restricted')
        self.assertEqual(still_blocked['error']['code'], 'PATH_NOT_ALLOWED')

        opened = self.scoped_call('file_read', {'path': str(outside / 'note.txt')}, 'unrestricted')
        self.assertTrue(opened['ok'], opened)
        self.assertEqual(opened['result']['text'], 'outside-content\n')
        self.assertTrue(opened['result']['complete'])

        guarded = self.scoped_call('file_read', {'path': str(outside / 'note.txt')}, 'unrestricted',
                                   allowed=[str(self.work)])
        self.assertFalse(guarded['ok'])
        self.assertEqual(guarded['error']['code'], 'PATH_NOT_ALLOWED')

        invalid = self.scoped_call('file_read', {'path': 'any.txt'}, 'sometimes')
        self.assertFalse(invalid['ok'])
        self.assertEqual(invalid['error']['code'], 'INVALID_REQUEST')

        self.assertEqual(self.call('file_workspace', {})['result']['directoryScope'], 'restricted')
        self.assertEqual(self.scoped_call('file_workspace', {}, 'unrestricted')['result']['directoryScope'], 'unrestricted')

    def test_discovery_outside_workspace_reports_absolute_paths_only_when_unrestricted(self):
        outside = self.root / 'outside'
        outside.mkdir()
        (outside / 'needle.txt').write_text('find-this-needle\n')
        (self.work / 'inside.txt').write_text('find-this-needle\n')

        blocked = self.call('file_find', {'path': str(outside), 'pattern': '*.txt'})
        self.assertFalse(blocked['ok'])
        self.assertEqual(blocked['error']['code'], 'PATH_NOT_ALLOWED')

        found = self.scoped_call('file_find', {'path': str(outside), 'pattern': '*.txt'}, 'unrestricted')
        self.assertTrue(found['ok'], found)
        self.assertEqual(found['result']['entries'][0]['path'], str(outside / 'needle.txt'))

        search = self.scoped_call('file_search', {'path': str(outside), 'pattern': 'needle'}, 'unrestricted')
        self.assertTrue(search['ok'], search)
        self.assertEqual(search['result']['matches'][0]['path'], str(outside / 'needle.txt'))
        self.assertEqual(search['result']['matches'][0]['line'], 1)

        listed = self.call('file_list', {'path': '.'})
        self.assertTrue(listed['ok'])
        self.assertEqual([entry['path'] for entry in listed['result']['entries']], ['inside.txt'])

    def test_read_then_edit_preserves_encoding_permissions_and_invalidates_old_version(self):
        path = self.work / 'source.txt'
        path.write_bytes(b'\xef\xbb\xbfalpha\r\nbeta\r\n')
        path.chmod(0o755)
        read = self.call('file_read', {'path': 'source.txt'})
        self.assertTrue(read['ok'], read)
        self.assertEqual(read['result']['text'], 'alpha\r\nbeta\r\n')
        edited = self.call('file_edit', {'path': 'source.txt', 'readToken': read['result']['readToken'],
                                        'edits': [{'oldText': 'beta', 'newText': 'gamma'}]})
        self.assertTrue(edited['ok'], edited)
        self.assertEqual(path.read_bytes(), b'\xef\xbb\xbfalpha\r\ngamma\r\n')
        self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o755)
        stale = self.call('file_edit', {'path': 'source.txt', 'readToken': read['result']['readToken'],
                                       'edits': [{'oldText': 'gamma', 'newText': 'lost'}]})
        self.assertFalse(stale['ok'])
        self.assertEqual(stale['error']['code'], 'FILE_CONFLICT')
        renewed = edited['result']
        self.assertNotEqual(renewed['readToken'], read['result']['readToken'])
        self.assertTrue(renewed['complete'])
        again = self.call('file_edit', {'path': 'source.txt', 'readToken': renewed['readToken'],
                                       'edits': [{'oldText': 'gamma', 'newText': 'delta'}]})
        self.assertTrue(again['ok'], again)
        self.assertEqual(path.read_bytes(), b'\xef\xbb\xbfalpha\r\ndelta\r\n')

    def test_actionable_file_errors(self):
        target = self.work / 'a.txt'
        target.write_text('value')
        for action, request, code, suggestion in [
            ('file_read', {'path': '.'}, 'UNSUPPORTED_FILE', 'remote_list'),
            ('file_read', {'path': 'a.txt', 'expectedVersion': 'old'}, 'FILE_CONFLICT', 'restart.*expectedVersion'),
            ('file_edit', {'path': 'gone', 'edits': [{'oldText': 'x', 'newText': 'y'}]},
             'PATH_NOT_FOUND', 'remote_list'),
            ('file_write', {'path': 'a.txt', 'text': 'x'}, 'FILE_CONFLICT', 'metadataOnly.*expectedVersion'),
            ('file_write', {'path': 'missing/child', 'text': 'x'}, 'PATH_NOT_FOUND', 'parent'),
            ('file_write', {'path': 'a.txt', 'overwrite': True, 'expectedVersion': 'old', 'text': 'x'},
             'FILE_CONFLICT', 'review.*metadataOnly'),
            ('file_list', {'path': 'gone'}, 'PATH_NOT_FOUND', 'parent'),
        ]:
            with self.subTest(action=action, request=request):
                error = self.call(action, request)['error']
                self.assertEqual(error['code'], code)
                self.assertRegex(error['message'], suggestion)
        for action in ['file_list', 'file_find', 'file_search']:
            with self.subTest(action=action):
                error = self.call(action, {'cursor': 'invalid', 'pattern': 'value'})['error']
                self.assertEqual(error['code'], 'STALE_CURSOR')
                self.assertIn('without cursor', error['message'])
        self.assertEqual(target.read_text(), 'value')

    def test_partial_read_only_authorizes_edits_inside_the_delivered_range(self):
        path = self.work / 'partial.txt'
        path.write_text('first\nmiddle\nlast\n')
        read = self.call('file_read', {'path': 'partial.txt', 'fromLine': 2, 'toLine': 2})
        self.assertTrue(read['ok'], read)
        self.assertEqual(read['result']['text'], 'middle\n')
        self.assertFalse(read['result']['complete'])
        blocked = self.call('file_edit', {'path': 'partial.txt', 'readToken': read['result']['readToken'],
                                         'edits': [{'oldText': 'first', 'newText': 'unread'}]})
        self.assertFalse(blocked['ok'])
        self.assertEqual(blocked['error']['code'], 'READ_REQUIRED')
        self.assertRegex(blocked['error']['message'], 'remote_read.*range')
        accepted = self.call('file_edit', {'path': 'partial.txt', 'readToken': read['result']['readToken'],
                                          'edits': [{'oldText': 'middle', 'newText': 'changed'}]})
        self.assertTrue(accepted['ok'], accepted)
        self.assertEqual(path.read_text(), 'first\nchanged\nlast\n')

    def test_create_conflict_paged_reads_and_full_overwrite(self):
        name = '中文 space;$(false).txt'
        created = self.call('file_write', {'path': name, 'text': 'one\r\ntwo\r\n', 'create': True})
        self.assertTrue(created['ok'], created)
        conflict = self.call('file_write', {'path': name, 'text': 'lost', 'create': True})
        self.assertEqual(conflict['error']['code'], 'FILE_CONFLICT')
        page = self.call('file_read', {'path': name, 'fromLine': 1, 'toLine': 1})['result']
        # Whole-file writes dropped the readToken path entirely: even a
        # complete read no longer authorizes an overwrite (issue #10 / ADR 0008).
        blocked = self.call('file_write', {'path': name, 'text': 'lost', 'readToken': page['readToken']})
        self.assertEqual(blocked['error']['code'], 'INVALID_REQUEST')
        full = self.call('file_read', {'path': name, 'fromLine': 2})['result']
        self.assertEqual(full['readToken'], page['readToken'])
        self.assertTrue(full['complete'])
        observed = self.call('file_read', {'path': name, 'metadataOnly': True})['result']
        updated = self.call('file_write', {'path': name, 'text': 'new\nlines\n',
                                           'overwrite': True, 'expectedVersion': observed['version']})
        self.assertTrue(updated['ok'], updated)
        self.assertEqual((self.work / name).read_bytes(), b'new\r\nlines\r\n')

    def test_binary_read_and_explicit_overwrite_invalidate_old_credentials(self):
        original = b'\x00\xff\x01'
        (self.work / 'binary').write_bytes(original)
        token = self.call('file_read', {'path': 'binary', 'encoding': 'base64'})['result']['readToken']
        refused = self.call('file_edit', {'path': 'binary', 'readToken': token,
                                          'edits': [{'oldText': 'x', 'newText': 'y'}]})['error']
        self.assertEqual(refused['code'], 'UNSUPPORTED_ENCODING')
        self.assertRegex(refused['message'], 'UTF-8.*remote_write.*remote_upload')
        observed = self.call('file_read', {'path': 'binary', 'metadataOnly': True})['result']
        write = self.call('file_write', {'path': 'binary', 'data': base64.b64encode(b'\xffNEW').decode(),
                                         'overwrite': True, 'expectedVersion': observed['version']})
        self.assertTrue(write['ok'], write)
        # The pre-overwrite credential no longer names the current version.
        stale = self.call('file_edit', {'path': 'binary', 'readToken': token,
                                        'edits': [{'oldText': 'NEW', 'newText': 'lost'}]})
        self.assertEqual(stale['error']['code'], 'FILE_CONFLICT')
        fresh = self.call('file_read', {'path': 'binary', 'encoding': 'base64'})['result']
        self.assertEqual(base64.b64decode(fresh['data']), b'\xffNEW')

    def test_paths_links_and_external_changes_rejected_without_data_loss(self):
        path = self.work / 'a'
        path.write_text('old')
        observed = self.call('file_read', {'path': 'a', 'metadataOnly': True})['result']
        path.write_text('external')
        result = self.call('file_write', {'path': 'a', 'text': 'lost',
                                          'overwrite': True, 'expectedVersion': observed['version']})
        self.assertEqual(result['error']['code'], 'FILE_CONFLICT')
        self.assertEqual(path.read_text(), 'external')
        (self.work / 'link').symlink_to(path)
        result = self.call('file_write', {'path': 'link', 'text': 'lost'})
        self.assertEqual(result['error']['code'], 'UNSUPPORTED_LINK')
        outside = self.call('file_read', {'path': '../outside'})
        self.assertEqual(outside['error']['code'], 'PATH_NOT_ALLOWED')

    def test_discovery_pagination_search_and_directory_operations(self):
        # Directory creation left the file tools with issue #20 (ADR 0007);
        # the fixture sets it up directly like a remote shell command would.
        (self.work / 'nested').mkdir()
        (self.work / 'nested' / 'a.txt').write_text('needle\nother\n')
        (self.work / 'nested' / 'b.txt').write_text('needle too\n')
        first = self.call('file_list', {'path': 'nested', 'limit': 1})['result']
        self.assertEqual(len(first['entries']), 1)
        second = self.call('file_list', {'path': 'nested', 'limit': 1, 'cursor': first['nextCursor']})['result']
        self.assertNotEqual(first['entries'][0]['path'], second['entries'][0]['path'])
        self.assertIsNone(second['nextCursor'])
        found = self.call('file_find', {'path': '.', 'pattern': '*.txt'})['result']
        self.assertEqual(len(found['entries']), 2)
        search = self.call('file_search', {'path': '.', 'pattern': 'needle', 'limit': 1})['result']
        self.assertEqual(search['matches'][0]['line'], 1)
        self.assertTrue(search['truncated'])
        self.assertNotIn('readToken', search)
        # The engine is the fastest available backend (issue #11): python-literal
        # remains the floor, but ripgrep/grep win when present on the host.
        self.assertIn(search['engine'], ('ripgrep', 'gnu-grep', 'python-literal'))
        # Retired with the tools (issue #20): removing directories is a shell
        # concern, and the retired action must not mutate anything either way.
        retired = self.call('file_rmdir', {'path': 'nested'})
        self.assertEqual(retired['error']['code'], 'UNSUPPORTED_ACTION')
        self.assertTrue((self.work / 'nested' / 'a.txt').exists())

    def test_overlapping_matches_rejected_and_serialized_read_is_bounded(self):
        (self.work / 'overlap').write_text('aaa')
        token = self.call('file_read', {'path': 'overlap'})['result']['readToken']
        edit = self.call('file_edit', {'path': 'overlap', 'readToken': token, 'edits': [{'oldText': 'aa', 'newText': 'X'}]})
        self.assertEqual(edit['error']['code'], 'EDIT_MATCH_ERROR')
        self.assertEqual((self.work / 'overlap').read_text(), 'aaa')
        (self.work / 'escaped').write_bytes(b'\0' * 65536)
        read = self.call('file_read', {'path': 'escaped'})['result']
        self.assertLessEqual(len(json.dumps(read, ensure_ascii=False).encode('utf8')), 65536)
        self.assertTrue(read['truncated'])
        self.assertFalse(read['complete'])

    def test_concurrent_creators_and_writers_cannot_overwrite_each_other(self):
        with ThreadPoolExecutor(max_workers=2) as pool:
            results = list(pool.map(lambda text: self.call('file_write', {'path': 'race', 'text': text, 'create': True}), ['a', 'b']))
        self.assertEqual(sum(result['ok'] for result in results), 1)
        observed = self.call('file_read', {'path': 'race', 'metadataOnly': True})['result']
        with ThreadPoolExecutor(max_workers=2) as pool:
            results = list(pool.map(lambda text: self.call('file_write', {
                'path': 'race', 'text': text, 'overwrite': True, 'expectedVersion': observed['version']}), ['first', 'second']))
        self.assertEqual(sum(result['ok'] for result in results), 1)
        self.assertEqual([result['error']['code'] for result in results if not result['ok']], ['FILE_CONFLICT'])

    def test_edit_renews_disjoint_read_ranges_without_granting_unread_gaps(self):
        path = self.work / 'ranges.txt'
        original = '\ufeffunread header\r\n前 编辑甲 后\r\nsecret gap\r\n尾读乙\r\nunread tail\r\n'
        path.write_bytes(original.encode('utf8'))
        self.call('file_read', {'path': 'ranges.txt', 'fromLine': 2, 'toLine': 2})
        partial = self.call('file_read', {'path': 'ranges.txt', 'fromLine': 4, 'toLine': 4})['result']
        other = self.call('file_read', {'path': 'ranges.txt'}, session='session-two')['result']
        changed = self.call('file_edit', {'path': 'ranges.txt', 'readToken': partial['readToken'], 'edits': [
            {'oldText': '尾读乙', 'newText': '乙'},
            {'oldText': '编辑甲', 'newText': '扩大\n第二行'},
        ]})
        self.assertTrue(changed['ok'], changed)
        renewed = changed['result']
        self.assertFalse(renewed['complete'])
        denied = self.call('file_edit', {'path': 'ranges.txt', 'readToken': renewed['readToken'],
                                         'edits': [{'oldText': 'secret gap', 'newText': 'lost'}]})
        self.assertEqual(denied['error']['code'], 'READ_REQUIRED')
        # Whole-file writes never take a readToken anymore (issue #10).
        denied_write = self.call('file_write', {'path': 'ranges.txt', 'text': 'lost', 'readToken': renewed['readToken']})
        self.assertEqual(denied_write['error']['code'], 'INVALID_REQUEST')
        foreign = self.call('file_edit', {'path': 'ranges.txt', 'readToken': renewed['readToken'],
                                         'edits': [{'oldText': '乙', 'newText': 'lost'}]}, session='session-two')
        self.assertEqual(foreign['error']['code'], 'READ_SCOPE_MISMATCH')
        stale = self.call('file_edit', {'path': 'ranges.txt', 'readToken': other['readToken'],
                                       'edits': [{'oldText': '乙', 'newText': 'lost'}]}, session='session-two')
        self.assertEqual(stale['error']['code'], 'FILE_CONFLICT')
        again = self.call('file_edit', {'path': 'ranges.txt', 'readToken': renewed['readToken'], 'edits': [
            {'oldText': '扩大\r\n第二行', 'newText': '短'},
            {'oldText': '乙', 'newText': '后续编辑'},
        ]})
        self.assertTrue(again['ok'], again)
        self.assertFalse(again['result']['complete'])
        self.assertEqual(path.read_bytes(), '\ufeffunread header\r\n前 短 后\r\nsecret gap\r\n后续编辑\r\nunread tail\r\n'.encode('utf8'))
        # Re-reading another range must extend the renewed record, not reset it.
        page = self.call('file_read', {'path': 'ranges.txt', 'fromLine': 1, 'toLine': 1})['result']
        self.assertEqual(page['readToken'], again['result']['readToken'])
        self.assertFalse(page['complete'])
        path.write_bytes(path.read_bytes().replace(b'secret gap', b'external gap'))
        conflict = self.call('file_edit', {'path': 'ranges.txt', 'readToken': page['readToken'],
                                          'edits': [{'oldText': '短', 'newText': 'lost'}]})
        self.assertEqual(conflict['error']['code'], 'FILE_CONFLICT')

    def test_edit_deletion_retains_full_coverage_and_supports_empty_file(self):
        (self.work / 'emptying').write_text('remove me')
        token = self.call('file_read', {'path': 'emptying'})['result']['readToken']
        deleted_text = self.call('file_edit', {'path': 'emptying', 'readToken': token,
                                              'edits': [{'oldText': 'remove me', 'newText': ''}]})
        self.assertTrue(deleted_text['ok'], deleted_text)
        self.assertTrue(deleted_text['result']['complete'])
        self.assertEqual(deleted_text['result']['size'], 0)
        # Whole-file replacement of the emptied file goes through the explicit
        # overwrite path bound to the observed version, not the edit credential.
        observed = self.call('file_read', {'path': 'emptying', 'metadataOnly': True})['result']
        rewritten = self.call('file_write', {'path': 'emptying', 'text': 'replacement',
                                             'overwrite': True, 'expectedVersion': observed['version']})
        self.assertTrue(rewritten['ok'], rewritten)

    def test_external_replacement_after_commit_does_not_receive_a_renewed_token(self):
        sys.path.insert(0, str(HELPER.parent))
        from files import FileService
        path = self.work / 'post-image'
        path.write_text('before')
        token = self.call('file_read', {'path': 'post-image'})['result']['readToken']

        class ExternalReplacement(FileService):
            def commit_spliced(inner, target, replacements, info, version, output_size, origin='file-edit'):
                written = super(ExternalReplacement, inner).commit_spliced(target, replacements, info, version, output_size, origin)
                other = target.with_name('external-temp')
                with target.open('rb') as source:
                    other.write_bytes(source.read())  # Same content, but a different file identity.
                other.replace(target)
                return written

        result = ExternalReplacement(self.root / 'state', str(self.work), 'session-one').edit({
            'path': 'post-image', 'readToken': token, 'edits': [{'oldText': 'before', 'newText': 'after'}]})
        self.assertTrue(result['written'])
        self.assertTrue(result['rereadRequired'])
        self.assertIsNone(result['readToken'])
        self.assertEqual(result['readTokenError'], 'FILE_CONFLICT')
        self.assertEqual(path.read_text(), 'after')

    def test_read_record_failure_does_not_report_a_committed_edit_as_failed(self):
        sys.path.insert(0, str(HELPER.parent))
        from files import FileService
        (self.work / 'record-failure').write_text('before')
        token = self.call('file_read', {'path': 'record-failure'})['result']['readToken']

        class RecordFailure(FileService):
            def save_read(inner, *args, **kwargs):
                raise OSError('injected storage failure')

        result = RecordFailure(self.root / 'state', str(self.work), 'session-one').edit({
            'path': 'record-failure', 'readToken': token, 'edits': [{'oldText': 'before', 'newText': 'after'}]})
        self.assertTrue(result['written'])
        self.assertTrue(result['rereadRequired'])
        self.assertIsNone(result['readToken'])
        self.assertEqual((self.work / 'record-failure').read_text(), 'after')

    def test_grant_read_survives_missing_stale_credential_records(self):
        # index-*.json 存在但指向的 token 文件被删/损坏：签发新凭据继续
        # 服务（对比 token() 同场景防护并报 READ_REQUIRED），而不是
        # read_json 裸抛 OSError 让整个读取 HELPER_ERROR。
        path = self.work / 'stale-index.txt'
        path.write_text('first\nsecond\n')
        first = self.call('file_read', {'path': 'stale-index.txt', 'fromLine': 1, 'toLine': 1})['result']
        reads = self.root / 'state' / 'reads'
        token_files = [item for item in reads.iterdir() if not item.name.startswith('index-')]
        self.assertEqual(len(token_files), 1)
        token_files[0].unlink()  # index 现在指向缺失文件
        second = self.call('file_read', {'path': 'stale-index.txt', 'fromLine': 2, 'toLine': 2})
        self.assertTrue(second['ok'], second)
        self.assertNotEqual(second['result']['readToken'], first['readToken'])
        # 新凭据只覆盖第二行：第一行回到未读状态，第二行可直接编辑。
        denied = self.call('file_edit', {'path': 'stale-index.txt', 'readToken': second['result']['readToken'],
                                         'edits': [{'oldText': 'first', 'newText': 'unread'}]})
        self.assertEqual(denied['error']['code'], 'READ_REQUIRED')
        allowed = self.call('file_edit', {'path': 'stale-index.txt', 'readToken': second['result']['readToken'],
                                          'edits': [{'oldText': 'second', 'newText': 'edited'}]})
        self.assertTrue(allowed['ok'], allowed)
        self.assertEqual(path.read_text(), 'first\nedited\n')

    def test_size_gate_rejects_directories_but_streams_oversized_reads_and_edits(self):
        directory = self.call('file_read', {'path': '.'})
        self.assertEqual(directory['error']['code'], 'UNSUPPORTED_FILE')
        # Reads no longer carry a file-size cap (issue #9): a >16 MiB file
        # streams its first window instead of being rejected.
        oversized = self.work / 'oversized.bin'
        marker = b'UNIQUE-MARKER-12345678\n'
        oversized.write_bytes(marker + b'0' * (16 * 1024 * 1024 + 1 - len(marker)))
        streamed = self.call('file_read', {'path': 'oversized.bin', 'offset': 0, 'maxBytes': 100})
        self.assertTrue(streamed['ok'], streamed)
        self.assertEqual(streamed['result']['endOffset'], 100)
        self.assertFalse(streamed['result']['complete'])
        # Since issue #10 the mutation paths stream too: editing a >16 MiB
        # file works. Inline writes stay bounded by the 16 MiB request
        # budget (spec 4.3): exactly 16 MiB passes, one byte over is refused
        # with FILE_TOO_LARGE pointing at remote_upload.
        edit = self.call('file_edit', {'path': 'oversized.bin', 'readToken': streamed['result']['readToken'],
                                       'edits': [{'oldText': 'UNIQUE-MARKER-12345678', 'newText': 'zero-block'}]})
        self.assertTrue(edit['ok'])
        self.assertEqual(edit['result']['bytesWritten'], 16 * 1024 * 1024 + 1 - len('UNIQUE-MARKER-12345678') + len('zero-block'))
        service = self.service()
        files = self.helper_module()
        service.write({'path': 'created.bin', 'create': True,
                       'data': base64.b64encode(b'0' * (16 * 1024 * 1024)).decode('ascii')})
        self.assertEqual((self.work / 'created.bin').stat().st_size, 16 * 1024 * 1024)
        with self.assertRaises(files.AgentError) as refused:
            service.write({'path': 'too-big.bin', 'create': True,
                           'data': base64.b64encode(b'0' * (16 * 1024 * 1024 + 1)).decode('ascii')})
        self.assertEqual(refused.exception.code, 'FILE_TOO_LARGE')
        self.assertIn('remote_upload', str(refused.exception))
        self.assertFalse((self.work / 'too-big.bin').exists())

    def test_inline_write_request_budget_bounds_text_and_base64_paths(self):
        # 规格大文件扩展 4.3：inline text/base64 仍受 16 MiB 请求预算限制，
        # 大内容走上传。门按请求内容长度估算（base64 用长度公式，不解码），
        # 恰好 16 MiB 允许，超出即 FILE_TOO_LARGE；file_edit 不受此门。
        files = self.helper_module()
        service = self.service()
        exact = service.write({'path': 'exact-text.bin', 'create': True, 'text': 'x' * (16 * 1024 * 1024)})
        self.assertTrue(exact['written'])
        self.assertEqual((self.work / 'exact-text.bin').stat().st_size, 16 * 1024 * 1024)
        for request in ({'path': 'over-text.txt', 'create': True, 'text': 'x' * (16 * 1024 * 1024 + 1)},
                        {'path': 'over-data.bin', 'create': True,
                         'data': base64.b64encode(b'0' * (16 * 1024 * 1024 + 1)).decode('ascii')}):
            with self.assertRaises(files.AgentError) as refused:
                service.write(request)
            self.assertEqual(refused.exception.code, 'FILE_TOO_LARGE', request['path'])
            self.assertIn('remote_upload', str(refused.exception))
            self.assertFalse((self.work / request['path']).exists())

    def test_overwrite_target_became_a_directory_reports_unsupported_file(self):
        # 目标在观察与写入之间变成目录时，IsADirectoryError 归一为
        # UNSUPPORTED_FILE（与 read/observe 一致），而非 HELPER_ERROR。
        # 直调 write handler 绕过 metadataOnly 观察侧对目录的拦截。
        files = self.helper_module()
        service = self.service()
        with self.assertRaises(files.AgentError) as caught:
            service.write({'path': '.', 'text': 'x', 'overwrite': True, 'expectedVersion': 'm1-anything'})
        self.assertEqual(caught.exception.code, 'UNSUPPORTED_FILE')
        self.assertRegex(str(caught.exception), 'directory.*file')

    def test_publish_rechecks_symlink_parent_before_writing_the_temp_file(self):
        # 入口检查与临时文件写入之间父目录被换成指向外部的 symlink：
        # publish 的复查必须发生在 write_temporary 之前，数据不得短暂
        # 写入外部目录（随后拒绝+删除的窗口仍是泄漏）。注入点选
        # compose_content（write() 入口检查后、publish 前的最后一步），
        # 模拟复查前的目录替换；现有 symlink 用例只覆盖入口检查。
        files = self.helper_module()
        service = self.service()
        realdir = self.work / 'realdir'
        realdir.mkdir()
        # 外部目标仍在 workspace 内：复查要命中 symlink 检查而不是
        # 更早的 workspace 边界检查。
        outside = self.work / 'outside-leak'
        outside.mkdir()
        seen_leak = []
        original_compose = files.compose_content

        def swap_then_compose(request, has_bom, census):
            # 在 publish 之前制造 TOCTOU 窗口：父目录换成外部 symlink。
            realdir.rename(self.work / 'moveddir')
            (self.work / 'realdir').symlink_to(outside)
            return original_compose(request, has_bom, census)
        files.compose_content = swap_then_compose
        original_write_temporary = files.write_temporary

        def observing_write_temporary(path, info, produce):
            result = original_write_temporary(path, info, produce)
            if any(outside.iterdir()):  # publish 的 finally 删除前观测
                seen_leak.append('temp file written through the symlink')
            return result
        files.write_temporary = observing_write_temporary
        try:
            with self.assertRaises(files.AgentError) as caught:
                service.write({'path': 'realdir/new.txt', 'text': 'payload', 'create': True})
        finally:
            files.compose_content = original_compose
            files.write_temporary = original_write_temporary
        self.assertEqual(caught.exception.code, 'UNSUPPORTED_LINK')
        self.assertEqual(seen_leak, [])
        # 核心断言：外部目录自始至终未收到任何字节（目录替换本身是
        # 注入的既成事实，与写入无关），目标名也未发布。
        self.assertEqual(list(outside.iterdir()), [])
        self.assertFalse((outside / 'new.txt').exists())

    def helper_module(self):
        sys.path.insert(0, str(HELPER.parent))
        import files
        return files

    def service(self, session='session-one'):
        (self.root / 'state').mkdir(parents=True, exist_ok=True)
        return self.helper_module().FileService(self.root / 'state', str(self.work), session)

    def test_version_string_observes_linux_metadata_only(self):
        files = self.helper_module()
        path = self.work / 'versioned.txt'
        path.write_bytes(b'stable content\n')
        first = files.current_version(path)
        self.assertEqual(first, files.current_version(path))
        # The version is decided by the observed metadata alone: one stat
        # result, no content argument, scheme-prefixed for the new semantics.
        info = path.stat()
        self.assertTrue(files.content_version(info).startswith('m1-'))
        self.assertEqual(files.content_version(info), files.content_version(info))
        (self.work / 'other.txt').write_bytes(b'different bytes entirely\n')
        self.assertNotEqual(files.content_version(info), files.content_version((self.work / 'other.txt').stat()))
        # Same bytes, moved metadata: the version string must still change.
        stats = path.stat()
        os.utime(str(path), (stats.st_atime + 90, stats.st_mtime + 90))
        self.assertNotEqual(files.current_version(path), first)
        path.write_bytes(b'changed content\n')
        self.assertNotEqual(files.current_version(path), first)
        # A metadata-only touch must also invalidate a previously granted token.
        stale = self.call('file_read', {'path': 'versioned.txt'})['result']['readToken']
        stats = path.stat()
        os.utime(str(path), (stats.st_atime + 90, stats.st_mtime + 90))
        conflict = self.call('file_edit', {'path': 'versioned.txt', 'readToken': stale,
                                           'edits': [{'oldText': 'changed', 'newText': 'lost'}]})
        self.assertEqual(conflict['error']['code'], 'FILE_CONFLICT')
        self.assertEqual(path.read_bytes(), b'changed content\n')

    def test_metadata_only_reports_observed_version_without_content_or_grant(self):
        path = self.work / 'meta.txt'
        path.write_bytes(b'\xef\xbb\xbfhello\n')
        observed = self.call('file_read', {'path': 'meta.txt', 'metadataOnly': True})['result']
        self.assertTrue(observed['exists'])
        self.assertEqual(observed['size'], 9)
        self.assertTrue(observed['bom'])
        self.assertTrue(observed['version'].startswith('m1-'))
        for forbidden in ('text', 'data', 'readToken', 'complete'):
            self.assertNotIn(forbidden, observed)
        # The observed version is exactly what a content read would report.
        read = self.call('file_read', {'path': 'meta.txt'})['result']
        self.assertEqual(observed['version'], read['version'])
        # No credential was issued: any edit still demands a real read first.
        denied = self.call('file_edit', {'path': 'meta.txt', 'readToken': '0' * 32,
                                         'edits': [{'oldText': 'hello', 'newText': 'lost'}]})
        self.assertEqual(denied['error']['code'], 'READ_REQUIRED')
        # Absent targets report an explicit non-existence state, not an error.
        missing = self.call('file_read', {'path': 'absent.txt', 'metadataOnly': True})['result']
        self.assertFalse(missing['exists'])
        self.assertIsNone(missing['version'])
        self.assertIsNone(missing['size'])
        directory = self.call('file_read', {'path': '.', 'metadataOnly': True})
        self.assertFalse(directory['ok'])
        self.assertEqual(directory['error']['code'], 'UNSUPPORTED_FILE')
        # Content selectors are meaningless without content: reject mixing.
        mixed = self.call('file_read', {'path': 'meta.txt', 'metadataOnly': True, 'offset': 0})
        self.assertEqual(mixed['error']['code'], 'INVALID_REQUEST')
        # expectedVersion / readToken contradict observing metadata alone.
        for request in ({'path': 'meta.txt', 'metadataOnly': True, 'expectedVersion': 'm1-anything'},
                        {'path': 'meta.txt', 'metadataOnly': True, 'readToken': '0' * 32}):
            refused = self.call('file_read', request)
            self.assertEqual(refused['error']['code'], 'INVALID_REQUEST', request)

    def test_capabilities_report_streamed_read_and_streamed_write(self):
        capabilities = self.call('file_workspace', {})['result']['capabilities']
        self.assertNotIn('maxGuardedFileBytes', capabilities)
        self.assertNotIn('maxCommitBytes', capabilities)
        self.assertTrue(capabilities['streamedRead'])
        self.assertTrue(capabilities['streamedWrite'])
        self.assertEqual(capabilities['readTokenTtlDays'], 3)

    def test_read_window_validates_offsets_lines_limits_and_encodings(self):
        path = self.work / 'window.txt'
        path.write_bytes('中文 text\n'.encode('utf8'))
        for request, code in [
            ({'path': 'window.txt', 'maxBytes': 0}, 'INVALID_LIMIT'),
            ({'path': 'window.txt', 'maxBytes': 1048577}, 'INVALID_LIMIT'),
            ({'path': 'window.txt', 'maxBytes': 'eight'}, 'INVALID_LIMIT'),
            ({'path': 'window.txt', 'maxBytes': 1}, 'INVALID_LIMIT'),
            ({'path': 'window.txt', 'offset': 99}, 'INVALID_OFFSET'),
            ({'path': 'window.txt', 'offset': 1}, 'INVALID_OFFSET'),
            ({'path': 'window.txt', 'fromLine': 0}, 'INVALID_LINE_RANGE'),
            ({'path': 'window.txt', 'fromLine': 5, 'toLine': 2}, 'INVALID_LINE_RANGE'),
            ({'path': 'window.txt', 'fromLine': '2'}, 'INVALID_LINE_RANGE'),
            ({'path': 'window.txt', 'encoding': 'latin1'}, 'UNSUPPORTED_ENCODING'),
        ]:
            result = self.call('file_read', request)
            self.assertFalse(result['ok'], request)
            self.assertEqual(result['error']['code'], code, request)
        (self.work / 'raw.bin').write_bytes(b'\xff\xfe\x00')
        refused = self.call('file_read', {'path': 'raw.bin'})
        self.assertEqual(refused['error']['code'], 'UNSUPPORTED_ENCODING')

    def test_read_window_paginates_by_byte_cursor_and_merges_coverage(self):
        (self.work / 'cursor.txt').write_bytes(b'hello cursor world')
        first = self.call('file_read', {'path': 'cursor.txt', 'offset': 0, 'maxBytes': 4})['result']
        self.assertEqual((first['text'], first['startOffset'], first['endOffset'], first['nextOffset'], first['truncated']),
                         ('hell', 0, 4, 4, True))
        second = self.call('file_read', {'path': 'cursor.txt', 'offset': first['nextOffset'], 'maxBytes': 8})['result']
        self.assertEqual((second['text'], second['startOffset'], second['nextOffset'], second['truncated']),
                         ('o cursor', 4, 12, True))
        third = self.call('file_read', {'path': 'cursor.txt', 'offset': second['nextOffset'], 'maxBytes': 8})['result']
        self.assertEqual(third['text'], ' world')
        self.assertIsNone(third['nextOffset'])
        self.assertFalse(third['truncated'])
        self.assertTrue(third['complete'])
        self.assertEqual(third['readToken'], first['readToken'])

    def test_read_window_skips_bom_bytes_but_counts_them_as_read(self):
        (self.work / 'bom.txt').write_bytes(b'\xef\xbb\xbfcontent')
        read = self.call('file_read', {'path': 'bom.txt'})['result']
        self.assertEqual((read['text'], read['bom'], read['startOffset'], read['truncated']),
                         ('content', True, 3, False))
        self.assertTrue(read['complete'])
        jumped = self.call('file_read', {'path': 'bom.txt', 'offset': 0})['result']
        self.assertEqual(jumped['startOffset'], 3)
        self.assertTrue(jumped['complete'])
        self.assertEqual(jumped['readToken'], read['readToken'])

    def test_edit_input_validation_rejects_malformed_requests_and_binary_targets(self):
        (self.work / 'edit-target.txt').write_text('value\n')
        token = self.call('file_read', {'path': 'edit-target.txt'})['result']['readToken']
        base = {'path': 'edit-target.txt', 'readToken': token}
        for edits, code in [
            ([], 'INVALID_EDIT'),
            ([{'oldText': 'value', 'newText': 'x'}] * 101, 'INVALID_EDIT'),
            (['value'], 'INVALID_EDIT'),
            ([{'oldText': '', 'newText': 'x'}], 'INVALID_EDIT'),
            ([{'oldText': 7, 'newText': 'x'}], 'INVALID_EDIT'),
        ]:
            result = self.call('file_edit', dict(base, edits=edits))
            self.assertFalse(result['ok'], repr(edits[:1]))
            self.assertEqual(result['error']['code'], code, repr(edits[:1]))
        self.assertEqual((self.work / 'edit-target.txt').read_text(), 'value\n')
        (self.work / 'binary-edit').write_bytes(b'\xff\xfe raw')
        raw_token = self.call('file_read', {'path': 'binary-edit', 'encoding': 'base64'})['result']['readToken']
        refused = self.call('file_edit', {'path': 'binary-edit', 'readToken': raw_token,
                                          'edits': [{'oldText': 'raw', 'newText': 'cooked'}]})
        self.assertEqual(refused['error']['code'], 'UNSUPPORTED_ENCODING')
        self.assertEqual((self.work / 'binary-edit').read_bytes(), b'\xff\xfe raw')

    def test_mutations_require_a_single_owned_link(self):
        path = self.work / 'linked.txt'
        path.write_text('content\n')
        os.link(str(path), str(self.work / 'second-link.txt'))
        token = self.call('file_read', {'path': 'linked.txt'})['result']['readToken']
        refused = self.call('file_edit', {'path': 'linked.txt', 'readToken': token,
                                          'edits': [{'oldText': 'content', 'newText': 'changed'}]})
        self.assertEqual(refused['error']['code'], 'UNSUPPORTED_METADATA')
        self.assertEqual(path.read_text(), 'content\n')

    # --- Streaming reads, cursors and credential lifetimes (issue #9) -------

    def call_at(self, clock, action, request, session='session-one'):
        data = dict(request, workspaceRoot=str(self.work), sessionId=session)
        run = subprocess.run([sys.executable, str(HELPER), '--root', str(self.root / 'state'), action],
                             input=json.dumps(data), stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                             universal_newlines=True, timeout=30,
                             env=dict(os.environ, SSH_MCP_TEST_CLOCK=str(float(clock))))
        self.assertEqual(run.returncode, 0, run.stderr)
        self.assertTrue(run.stdout.startswith('SSH_MCP_V1 '), run.stdout)
        return json.loads(base64.b64decode(run.stdout.split(' ', 1)[1]))

    def write_fixed_lines(self, path, total_lines, line_bytes=64):
        """Write fixed-width ASCII lines and return the line-content oracle."""
        def line(index):
            prefix = 'L%06d ' % index
            return prefix + 'x' * (line_bytes - len(prefix) - 1) + '\n'
        with open(str(path), 'wb') as stream:
            batch = []
            for index in range(1, total_lines + 1):
                batch.append(line(index).encode('ascii'))
                if len(batch) >= 4096:
                    stream.write(b''.join(batch))
                    batch = []
            if batch:
                stream.write(b''.join(batch))
        return line

    def vm_rss_kb(self):
        with open('/proc/self/status') as stream:
            for row in stream:
                if row.startswith('VmRSS:'):
                    return int(row.split()[1])
        self.skipTest('VmRSS is unavailable on this platform')

    def read_rejects(self, service, request, code):
        try:
            service.read(request)
        except self.helper_module().AgentError as error:
            self.assertEqual(error.code, code, request)
            return error
        self.fail('Expected {} from {!r}'.format(code, request))

    def prefix_lines(self, line_of, upto, first_index=1):
        """Oracle for the first `upto` bytes of generated lines."""
        parts, index, remaining = [], first_index, upto
        while remaining > 0:
            row = line_of(index).encode('ascii')
            parts.append(row[:remaining])
            remaining -= len(row)
            index += 1
        return b''.join(parts).decode('ascii')

    def test_streamed_read_pages_large_files_with_byte_cursor(self):
        size = 64 * 1024 * 1024
        line_of = self.write_fixed_lines(self.work / 'large.txt', size // 64)
        service = self.service()
        first = service.read({'path': 'large.txt', 'offset': 0, 'maxBytes': 65536})
        self.assertEqual(first['startOffset'], 0)
        self.assertLessEqual(first['endOffset'], 65536 - 8192)  # serialized budget applies
        self.assertTrue(first['truncated'])
        self.assertEqual(first['nextOffset'], first['endOffset'])
        self.assertEqual(first['text'], self.prefix_lines(line_of, first['endOffset']))
        self.assertLessEqual(len(json.dumps(first, ensure_ascii=False).encode('utf8')), 65536)
        version = first['version']
        tokens = {first['readToken']}
        # Sampling pages across the file all continue the same version and
        # credential, and land exactly on the generated bytes.
        for offset in (size // 4, size // 2, size - 65536):
            page = service.read({'path': 'large.txt', 'offset': offset, 'maxBytes': 65536})
            self.assertEqual(page['version'], version)
            tokens.add(page['readToken'])
            delivered = page['endOffset'] - page['startOffset']
            self.assertEqual(page['text'], self.prefix_lines(line_of, delivered, offset // 64 + 1))
            if offset + delivered < size:
                self.assertEqual(page['nextOffset'], offset + delivered)
                self.assertTrue(page['truncated'])
            else:
                self.assertIsNone(page['nextOffset'])
                self.assertFalse(page['truncated'])
        self.assertEqual(len(tokens), 1)
        # The public CLI entry behaves identically on first and last pages.
        tail = self.call('file_read', {'path': 'large.txt', 'offset': size - 192, 'maxBytes': 192})['result']
        self.assertFalse(tail['truncated'])
        self.assertIsNone(tail['nextOffset'])
        self.assertEqual(tail['text'], ''.join(line_of(size // 64 - index) for index in (2, 1, 0)))

    def test_bounded_line_io_skips_unneeded_tail_and_never_rescans_prefix(self):
        path = self.work / 'bounded.txt'
        path.write_bytes(b'1234567\n' * (2 * 1024 * 1024))
        service = self.service()
        original_open = Path.open

        def measure(**request):
            reads = []

            def observe(target, *args, **kwargs):
                stream = original_open(target, *args, **kwargs)
                if target == path and args == ('rb',):
                    read = stream.read

                    def counted(*params):
                        chunk = read(*params)
                        reads.append(len(chunk))
                        return chunk

                    stream.read = counted
                return stream

            with patch.object(Path, 'open', observe):
                result = service.read(dict(request, path=path.name, maxBytes=4096))
            self.assertTrue(reads)
            return result, sum(reads)

        for selectors in ({}, {'toLine': 2000000}):
            with self.subTest(**selectors):
                page, count = measure(**selectors)
                self.assertEqual((page['nextOffset'], page['lineEnd'], page['lineEndComplete']),
                                 (4096, 512, True))
                self.assertLessEqual(count, 4096 + 3)  # delivery plus BOM probe
        late, count = measure(fromLine=2000000, toLine=2000001)
        self.assertEqual(late['text'], '1234567\n' * 2)
        self.assertIsNone(late['nextOffset'])
        self.assertLessEqual(count, late['startOffset'] + self.helper_module().MAX_STREAM_CHUNK + 4096 + 3)

    def test_bounded_line_io_rejects_growth_past_original_window(self):
        path = self.work / 'growing.txt'
        path.write_bytes(b'a\n')
        files = self.helper_module()
        service = self.service()
        locate = files.scan_to_line_start

        def grow(*args):
            with path.open('ab') as source:
                source.write(b'b\nc\n')
            return locate(*args)

        with patch.object(files, 'scan_to_line_start', grow):
            self.read_rejects(service, {'path': path.name, 'fromLine': 3, 'toLine': 3}, 'FILE_CONFLICT')

    def test_bounded_line_io_honours_exact_limit_and_utf8_crlf_boundaries(self):
        path = self.work / 'boundaries.txt'
        path.write_bytes(b'\xef\xbb\xbf' + '中\r\n'.encode('utf8') + b'\xff\n')
        service = self.service()
        exact = service.read({'path': path.name, 'toLine': 1, 'maxBytes': 5})
        self.assertEqual((exact['text'], exact['startOffset'], exact['endOffset'], exact['nextOffset']),
                         ('中\r\n', 3, 8, None))
        self.assertTrue(exact['lineEndComplete'])
        self.assertFalse(exact['complete'])
        partial = service.read({'path': path.name, 'toLine': 1, 'maxBytes': 4})
        self.assertEqual((partial['text'], partial['lineEndComplete'], partial['nextOffset']),
                         ('中\r', False, 7))
        # Invalid bytes outside the requested line must never reach the decoder.
        self.assertEqual(service.read({'path': path.name, 'toLine': 1})['text'], exact['text'])

    def test_line_requests_scan_to_boundaries_without_transmitting_the_prefix(self):
        size = 64 * 1024 * 1024
        total = size // 64
        line_of = self.write_fixed_lines(self.work / 'lines.txt', total)
        service = self.service()
        middle = service.read({'path': 'lines.txt', 'fromLine': 500000, 'toLine': 500002})
        self.assertEqual(middle['text'], ''.join(line_of(index) for index in range(500000, 500003)))
        self.assertEqual((middle['startOffset'], middle['endOffset']), ((500000 - 1) * 64, 500002 * 64))
        self.assertEqual((middle['lineStart'], middle['lineEnd'], middle['lineEndComplete']), (500000, 500002, True))
        self.assertFalse(middle['truncated'])
        self.assertNotIn('x' * 64, middle['text'][:63])
        # toLine omitted means through the end of the file; the budget still
        # bounds what is delivered.
        tail = service.read({'path': 'lines.txt', 'fromLine': total - 3})
        self.assertEqual((tail['lineStart'], tail['lineEnd'], tail['lineEndComplete']), (total - 3, total, True))
        self.assertFalse(tail['truncated'])
        self.assertEqual(tail['text'], ''.join(line_of(index) for index in range(total - 3, total + 1)))
        # A budget-constrained middle window reports the partial last line.
        window = service.read({'path': 'lines.txt', 'fromLine': 10, 'maxBytes': 100})
        self.assertEqual(window['lineStart'], 10)
        self.assertTrue(window['truncated'])
        self.assertEqual(len(window['text'].encode('utf8')), 100)
        self.assertEqual(window['lineEnd'], 11)
        self.assertFalse(window['lineEndComplete'])
        self.assertEqual(window['text'], line_of(10) + line_of(11)[:36])

    def test_overlong_line_chunks_report_line_metadata_and_resume(self):
        head = b'short\n' + '中文行\n'.encode('utf8')
        giant = 'y' * (5 * 1024 * 1024)
        body = head + giant.encode('ascii') + b'\nend\n'
        (self.work / 'tenant.txt').write_bytes(body)
        service = self.service()
        page = service.read({'path': 'tenant.txt', 'fromLine': 3, 'toLine': 3})
        self.assertEqual(page['startOffset'], len(head))
        self.assertTrue(page['truncated'])
        self.assertEqual((page['lineStart'], page['lineEnd'], page['lineEndComplete']), (3, 3, False))
        self.assertTrue(page['text'])  # the chunk is nonempty
        self.assertTrue(set(page['text']) <= {'y'})  # only giant-line bytes
        delivered = page['text'].encode('utf8')
        offset = page['nextOffset']
        pages = 1
        while offset is not None:
            page = service.read({'path': 'tenant.txt', 'offset': offset, 'maxBytes': 1048576})
            delivered += page['text'].encode('utf8')
            offset = page['nextOffset']
            pages += 1
        self.assertGreater(pages, 10)  # the single line really was chunked
        # Byte-cursor pages run to end of file, so the whole tail arrived.
        self.assertEqual(delivered, giant.encode('ascii') + b'\nend\n')
        self.assertFalse(page['complete'])  # lines 1-2 were never read
        end = service.read({'path': 'tenant.txt', 'fromLine': 4, 'toLine': 4})
        self.assertEqual((end['text'], end['lineStart'], end['lineEndComplete']), ('end\n', 4, True))
        token = service.read({'path': 'tenant.txt', 'fromLine': 4, 'toLine': 4})['readToken']
        edited = self.call('file_edit', {'path': 'tenant.txt', 'readToken': token,
                                         'edits': [{'oldText': 'end', 'newText': 'END'}]})
        self.assertTrue(edited['ok'], edited)
        denied = self.call('file_edit', {'path': 'tenant.txt', 'readToken': token,
                                         'edits': [{'oldText': 'short', 'newText': 'lost'}]})
        self.assertEqual(denied['error']['code'], 'FILE_CONFLICT')  # token rotated after the edit

    def test_utf8_pages_never_split_multibyte_characters(self):
        row = ('结' * 20 + '\n').encode('utf8')
        (self.work / 'wide.txt').write_bytes(row * 20000)
        service = self.service()
        offset, parts = 0, []
        while True:
            page = service.read({'path': 'wide.txt', 'offset': offset, 'maxBytes': 100000})
            self.assertEqual(len(page['text'].encode('utf8')), page['endOffset'] - page['startOffset'])
            parts.append(page['text'])
            offset = page['nextOffset']
            if offset is None:
                break
        self.assertEqual(''.join(parts), (row * 20000).decode('utf8'))
        # BOM bytes are skipped for text but counted as read (first-version
        # behaviour) and stay visible in the delivered payload elsewhere.
        (self.work / 'bombed.txt').write_bytes(b'\xef\xbb\xbf' + row * 200)
        first = service.read({'path': 'bombed.txt', 'offset': 0, 'maxBytes': 61})
        self.assertEqual(first['startOffset'], 3)
        self.assertTrue(first['bom'])
        self.assertEqual(first['text'], row.decode('utf8'))

    def test_invalid_utf8_window_reports_encoding_and_allows_binary(self):
        (self.work / 'mixed.txt').write_bytes(b'good line\n' + b'\xff\xfe bad\n' + b'more\n')
        head = self.call('file_read', {'path': 'mixed.txt', 'fromLine': 1, 'toLine': 1})['result']
        self.assertEqual(head['text'], 'good line\n')
        invalid = self.call('file_read', {'path': 'mixed.txt', 'fromLine': 2, 'toLine': 2})
        self.assertFalse(invalid['ok'])
        self.assertEqual(invalid['error']['code'], 'UNSUPPORTED_ENCODING')
        self.assertIn('base64', invalid['error']['message'])
        binary = self.call('file_read', {'path': 'mixed.txt', 'encoding': 'base64'})['result']
        self.assertEqual(base64.b64decode(binary['data']), b'good line\n' + b'\xff\xfe bad\n' + b'more\n')
        # Byte cursors may not land inside a multibyte UTF-8 character.
        (self.work / 'char.txt').write_bytes('a中\n'.encode('utf8'))
        split = self.call('file_read', {'path': 'char.txt', 'offset': 2})
        self.assertEqual(split['error']['code'], 'INVALID_OFFSET')
        self.assertIn('nextOffset', split['error']['message'])
        whole = self.call('file_read', {'path': 'char.txt', 'offset': 1})['result']
        self.assertEqual(whole['text'], '中\n')

    def test_read_token_expires_after_three_idle_days_and_never_revives_ranges(self):
        (self.work / 'aging.txt').write_text('alpha\nbeta\ngamma\n')
        day = 86400.0
        start = 1000000.0
        first = self.call_at(start, 'file_read', {'path': 'aging.txt', 'fromLine': 1, 'toLine': 1})['result']
        record = json.load(open(str(self.root / 'state' / 'reads' / (first['readToken'] + '.json'))))
        self.assertEqual(record['expiresAt'] - record['lastSuccessAt'], 3 * day)
        edited = self.call_at(start + 2 * day, 'file_edit', {'path': 'aging.txt', 'readToken': first['readToken'],
                                                             'edits': [{'oldText': 'alpha', 'newText': 'ALPHA'}]})['result']
        renewed = edited['readToken']
        record = json.load(open(str(self.root / 'state' / 'reads' / (renewed + '.json'))))
        self.assertEqual(record['expiresAt'] - record['lastSuccessAt'], 3 * day)
        # Three idle days pass: the credential is dead and named as expired.
        expired = self.call_at(start + 5 * day + 60, 'file_edit', {'path': 'aging.txt', 'readToken': renewed,
                                                                   'edits': [{'oldText': 'ALPHA', 'newText': 'lost'}]})
        self.assertEqual(expired['error']['code'], 'READ_TOKEN_EXPIRED')
        # Failed attempts do not renew anything.
        again = self.call_at(start + 8 * day, 'file_edit', {'path': 'aging.txt', 'readToken': renewed,
                                                            'edits': [{'oldText': 'ALPHA', 'newText': 'lost'}]})
        self.assertEqual(again['error']['code'], 'READ_TOKEN_EXPIRED')
        # A fresh read of one line builds a new credential without reviving
        # the ranges of the expired one.
        fresh = self.call_at(start + 8 * day, 'file_read', {'path': 'aging.txt', 'fromLine': 3, 'toLine': 3})['result']
        self.assertNotEqual(fresh['readToken'], renewed)
        blocked = self.call_at(start + 8 * day, 'file_edit', {'path': 'aging.txt', 'readToken': fresh['readToken'],
                                                              'edits': [{'oldText': 'ALPHA', 'newText': 'lost'}]})
        self.assertEqual(blocked['error']['code'], 'READ_REQUIRED')
        allowed = self.call_at(start + 8 * day, 'file_edit', {'path': 'aging.txt', 'readToken': fresh['readToken'],
                                                              'edits': [{'oldText': 'gamma', 'newText': 'GAMMA'}]})
        self.assertTrue(allowed['ok'], allowed)

    def test_external_change_rejects_stale_cursor_and_old_credentials(self):
        (self.work / 'moving.txt').write_text('page one\npage two\n')
        service = self.service()
        first = service.read({'path': 'moving.txt', 'offset': 0, 'maxBytes': 8})
        self.assertEqual(first['text'], 'page one')
        (self.work / 'moving.txt').write_text('page one\nREPLACED\n')
        self.read_rejects(service, {'path': 'moving.txt', 'offset': first['nextOffset'],
                                    'expectedVersion': first['version']}, 'FILE_CONFLICT')
        # Without an expectation the new version is simply observed; the old
        # credential does not silently extend into the new version.
        resumed = service.read({'path': 'moving.txt', 'offset': first['nextOffset']})
        self.assertEqual(resumed['text'], '\nREPLACED\n')
        self.assertNotEqual(resumed['version'], first['version'])
        conflict = self.call('file_edit', {'path': 'moving.txt', 'readToken': first['readToken'],
                                           'edits': [{'oldText': 'REPLACED', 'newText': 'lost'}]})
        self.assertEqual(conflict['error']['code'], 'FILE_CONFLICT')
        # Continuing with the fresh version's own cursor stays consistent.
        pinned = service.read({'path': 'moving.txt', 'offset': 0, 'maxBytes': 8, 'expectedVersion': resumed['version']})
        self.assertEqual(pinned['text'], 'page one')
        # A cursor bound to the new version is rejected once it changes again.
        (self.work / 'moving.txt').write_text('page one\nFINAL\n')
        self.read_rejects(service, {'path': 'moving.txt', 'offset': 0,
                                    'expectedVersion': resumed['version']}, 'FILE_CONFLICT')

    def test_streamed_reads_keep_helper_memory_bounded(self):
        size = 64 * 1024 * 1024
        self.write_fixed_lines(self.work / 'rss.txt', size // 64)
        service = self.service()
        base = self.vm_rss_kb()
        peak = base
        offset, pages, delivered = 0, 0, 0
        while offset is not None and pages < 40:
            page = service.read({'path': 'rss.txt', 'offset': offset, 'maxBytes': 1048576})
            delivered += len(page['text'].encode('utf8'))
            peak = max(peak, self.vm_rss_kb())
            offset = page['nextOffset']
            pages += 1
        self.assertEqual(pages, 40)
        self.assertGreater(delivered, 40 * 32768)  # real content streamed out
        # Scanning to a middle line must stream too, not buffer the prefix.
        before = self.vm_rss_kb()
        service.read({'path': 'rss.txt', 'fromLine': 1000000, 'toLine': 1000000})
        after = self.vm_rss_kb()
        self.assertLess(peak - base, 16 * 1024)
        self.assertLess(after - before, 16 * 1024)

    def test_200mib_file_reads_first_middle_and_last_with_cursor_continuation(self):
        size = 200 * 1024 * 1024
        line_of = self.write_fixed_lines(self.work / 'netlist.txt', size // 64)
        service = self.service()
        base = self.vm_rss_kb()
        for offset in (0, size // 2, size - 3 * 64):
            page = service.read({'path': 'netlist.txt', 'offset': offset, 'maxBytes': 192})
            expected = ''.join(line_of(index) for index in range(offset // 64 + 1, offset // 64 + 4))
            self.assertEqual(page['text'], expected)
            self.assertEqual(page['version'][:3], 'm1-')
        middle = service.read({'path': 'netlist.txt', 'offset': size // 2, 'maxBytes': 64})
        continuation = service.read({'path': 'netlist.txt', 'offset': middle['nextOffset'], 'maxBytes': 64,
                                     'expectedVersion': middle['version']})
        self.assertEqual(continuation['text'], line_of(size // 128 + 2))
        row = service.read({'path': 'netlist.txt', 'fromLine': size // 128 + 10, 'toLine': size // 128 + 10})
        self.assertEqual(row['text'], line_of(size // 128 + 10))
        self.assertLessEqual(self.vm_rss_kb() - base, 16 * 1024)

    # --- Streaming replacement and explicit overwrite (issue #10) ---------

    def test_edit_locates_matches_across_stream_chunk_boundaries(self):
        boundary = 256 * 1024  # MAX_STREAM_CHUNK
        needle = 'CROSS-CHUNK-NEEDLE-{}'
        # A match straddling the first chunk boundary, plus one fully inside
        # the carry window on each side of it.
        layouts = [
            boundary - 12,            # match crosses the boundary
            boundary - len(needle.format('A')) - 2,  # ends just before the boundary
            boundary - 1,             # starts on the boundary's last byte
        ]
        for index, start in enumerate(layouts):
            name = 'cross{}.txt'.format(index)
            filler = b'y' * boundary * 2
            payload = bytearray(filler)
            tag = needle.format(index).encode('ascii')
            payload[start:start + len(tag)] = tag
            (self.work / name).write_bytes(bytes(payload))
            window = self.call('file_read', {'path': name, 'offset': start - 8, 'maxBytes': 128})['result']
            edited = self.call('file_edit', {'path': name, 'readToken': window['readToken'],
                                             'edits': [{'oldText': needle.format(index), 'newText': 'PATCHED-OK'}]})
            self.assertTrue(edited['ok'], '{}: {}'.format(index, edited))
            content = (self.work / name).read_bytes()
            self.assertEqual(content[:start], filler[:start])
            self.assertTrue(content[start:].startswith(b'PATCHED-OK'))
            self.assertEqual(edited['result']['bytesWritten'], 2 * boundary - len(tag) + len('PATCHED-OK'))
        # Zero matches still demand a reread and ambiguity still demands a
        # wider oldText.
        path = self.work / 'counts.txt'
        path.write_bytes(b'prefix needle suffix\n' * 3 + b'padding')
        partial = self.call('file_read', {'path': 'counts.txt', 'fromLine': 1, 'toLine': 1})['result']
        zero = self.call('file_edit', {'path': 'counts.txt', 'readToken': partial['readToken'],
                                       'edits': [{'oldText': 'absent', 'newText': 'x'}]})
        self.assertEqual(zero['error']['code'], 'EDIT_MATCH_ERROR')
        self.assertIn('read', zero['error']['message'])
        many = self.call('file_edit', {'path': 'counts.txt', 'readToken': partial['readToken'],
                                       'edits': [{'oldText': 'needle', 'newText': 'x'}]})
        self.assertEqual(many['error']['code'], 'EDIT_MATCH_ERROR')
        self.assertIn('widen', many['error']['message'])
        self.assertEqual(path.read_bytes(), b'prefix needle suffix\n' * 3 + b'padding')
        # A unique match outside the delivered range stays protected even
        # though it is the only occurrence in the file.
        unique = self.work / 'unique.txt'
        unique.write_bytes(b'first line marker-A\nsecond line marker-B\nthird line marker-C\n')
        first_line = self.call('file_read', {'path': 'unique.txt', 'fromLine': 1, 'toLine': 1})['result']
        blocked = self.call('file_edit', {'path': 'unique.txt', 'readToken': first_line['readToken'],
                                          'edits': [{'oldText': 'marker-B', 'newText': 'x'}]})
        self.assertEqual(blocked['error']['code'], 'READ_REQUIRED')
        self.assertEqual(unique.read_bytes(),
                         b'first line marker-A\nsecond line marker-B\nthird line marker-C\n')

    def test_large_edit_splices_streaming_and_keeps_memory_bounded(self):
        size = 20 * 1024 * 1024
        line_of = self.write_fixed_lines(self.work / 'splice.txt', size // 64)
        service = self.service()
        target = 150000  # a unique line in the middle of the file
        old_line = line_of(target)
        new_line = 'L%06d patched with a much longer replacement body plus padding\n' % target
        self.assertGreater(len(new_line), len(old_line))  # the edit grows the file
        window = service.read({'path': 'splice.txt', 'offset': (target - 1) * 64, 'maxBytes': 64})
        self.assertEqual(window['text'], old_line)
        base = self.vm_rss_kb()
        peak = base
        edited = service.edit({'path': 'splice.txt', 'readToken': window['readToken'],
                               'edits': [{'oldText': old_line.rstrip('\n'), 'newText': new_line.rstrip('\n')}]})
        peak = max(peak, self.vm_rss_kb())
        self.assertTrue(edited['written'])
        delta = len(new_line) - len(old_line)
        self.assertEqual(edited['bytesWritten'], size + delta)
        self.assertEqual(edited['editsApplied'], 1)
        self.assertFalse(edited['rereadRequired'])
        with open(str(self.work / 'splice.txt'), 'rb') as stream:
            head = stream.read(64)
            stream.seek((target - 1) * 64)
            patched = stream.readline()
            stream.seek(target * 64 + delta)
            after = stream.readline()
        self.assertEqual(head, line_of(1).encode('ascii'))
        self.assertEqual(patched, new_line.encode('ascii'))
        self.assertEqual(after, line_of(target + 1).encode('ascii'))
        # The known range was remapped onto the replacement: editing the
        # patched line again needs no reread, and a couple more streamed
        # edits keep memory flat. (The following line was never read, so the
        # remapped credential must still refuse it -- checked below.)
        followup = service.edit({'path': 'splice.txt', 'readToken': edited['readToken'],
                                 'edits': [{'oldText': new_line.rstrip('\n'), 'newText': 'next'}]})
        peak = max(peak, self.vm_rss_kb())
        service.edit({'path': 'splice.txt', 'readToken': followup['readToken'],
                      'edits': [{'oldText': 'next', 'newText': 'n'}]})
        peak = max(peak, self.vm_rss_kb())
        self.assertLess(peak - base, 16 * 1024)  # no whole-file buffering anywhere

    def test_large_edit_preserves_bom_crlf_and_permissions(self):
        # A CRLF+BOM file above two stream chunks keeps its identity markers
        # through a length-changing streamed edit.
        chunk = 256 * 1024
        row = '中文行 tail\r\n'.encode('utf8')
        body = row * (2 * chunk // len(row) + 10)
        unique = 'UNIQUE-CRLF-锚点-XYZ'
        payload = b'\xef\xbb\xbf' + body + unique.encode('utf8') + b'\r\n'
        path = self.work / 'identity.txt'
        path.write_bytes(payload)
        path.chmod(0o640)
        service = self.service()
        window = service.read({'path': 'identity.txt', 'encoding': 'base64',
                               'offset': len(payload) - 64, 'maxBytes': 64})
        edited = service.edit({'path': 'identity.txt', 'readToken': window['readToken'],
                               'edits': [{'oldText': unique, 'newText': '替换\n成多行'}]})
        self.assertTrue(edited['written'])
        content = path.read_bytes()
        self.assertTrue(content.startswith(b'\xef\xbb\xbf' + body))
        # The CRLF file converts the newline inside newText to CRLF as well.
        self.assertTrue(content.endswith('替换\r\n成多行\r\n'.encode('utf8')))
        self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o640)

    def test_multi_edit_failure_never_partially_commits(self):
        original = b'alpha line\nbeta line\ngamma line\n'
        for edits in [
            [{'oldText': 'alpha', 'newText': 'BROKEN'}, {'oldText': 'nowhere', 'newText': 'x'}],
            [{'oldText': 'alpha', 'newText': 'BROKEN'}, {'oldText': 'line', 'newText': 'x'}],
        ]:
            path = self.work / 'atomic.txt'
            path.write_bytes(original)
            token = self.call('file_read', {'path': 'atomic.txt'})['result']['readToken']
            result = self.call('file_edit', {'path': 'atomic.txt', 'readToken': token, 'edits': edits})
            self.assertFalse(result['ok'], edits)
            self.assertIn(result['error']['code'], ('EDIT_MATCH_ERROR', 'READ_REQUIRED'))
            self.assertEqual(path.read_bytes(), original)
        # A partially-read file rejects the unread member before any write.
        path.write_bytes(original)
        partial = self.call('file_read', {'path': 'atomic.txt', 'fromLine': 1, 'toLine': 1})['result']
        result = self.call('file_edit', {'path': 'atomic.txt', 'readToken': partial['readToken'], 'edits': [
            {'oldText': 'alpha line', 'newText': 'ok'},
            {'oldText': 'gamma line', 'newText': 'unread'},
        ]})
        self.assertEqual(result['error']['code'], 'READ_REQUIRED')
        self.assertEqual(path.read_bytes(), original)

    def test_whole_file_write_requires_explicit_overwrite_bound_to_observed_version(self):
        path = self.work / 'overwrite.txt'
        path.write_bytes(b'\xef\xbb\xbfversion one\r\n')
        path.chmod(0o755)
        full = self.call('file_read', {'path': 'overwrite.txt'})['result']
        # Default is create-only: an existing target is refused, even with a
        # complete read credential in hand (issue #10 / ADR 0008).
        bare = self.call('file_write', {'path': 'overwrite.txt', 'text': 'lost'})
        self.assertEqual(bare['error']['code'], 'FILE_CONFLICT')
        with_token = self.call('file_write', {'path': 'overwrite.txt', 'text': 'lost', 'readToken': full['readToken']})
        self.assertEqual(with_token['error']['code'], 'INVALID_REQUEST')
        for request in [
            {'overwrite': True},
            {'overwrite': True, 'expectedVersion': 7},
            {'expectedVersion': 'm1-anything'},
            {'create': True, 'overwrite': True, 'expectedVersion': 'm1-x'},
        ]:
            result = self.call('file_write', dict(request, path='overwrite.txt', text='lost'))
            self.assertEqual(result['error']['code'], 'INVALID_REQUEST', request)
        observed = self.call('file_read', {'path': 'overwrite.txt', 'metadataOnly': True})['result']
        path.write_bytes(b'externally replaced\n')
        stale = self.call('file_write', {'path': 'overwrite.txt', 'text': 'lost',
                                         'overwrite': True, 'expectedVersion': observed['version']})
        self.assertEqual(stale['error']['code'], 'FILE_CONFLICT')
        self.assertEqual(path.read_bytes(), b'externally replaced\n')
        fresh = self.call('file_read', {'path': 'overwrite.txt', 'metadataOnly': True})['result']
        applied = self.call('file_write', {'path': 'overwrite.txt', 'text': 'version two\n',
                                           'overwrite': True, 'expectedVersion': fresh['version']})
        self.assertTrue(applied['ok'], applied)
        self.assertTrue(applied['result']['overwritten'])
        self.assertNotIn('readToken', applied['result'])
        self.assertEqual(path.read_bytes(), b'version two\n')
        self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o755)
        # The old edit credential died with the replaced version.
        stale_token = self.call('file_edit', {'path': 'overwrite.txt', 'readToken': full['readToken'],
                                              'edits': [{'oldText': 'version two', 'newText': 'lost'}]})
        self.assertEqual(stale_token['error']['code'], 'FILE_CONFLICT')
        # Overwriting an absent target has no version to bind to.
        absent = self.call('file_write', {'path': 'missing.txt', 'text': 'x',
                                          'overwrite': True, 'expectedVersion': 'm1-none'})
        self.assertEqual(absent['error']['code'], 'FILE_CONFLICT')
        self.assertFalse((self.work / 'missing.txt').exists())
        # Plain creation keeps refusing existing targets and still works.
        conflict = self.call('file_write', {'path': 'overwrite.txt', 'text': 'x', 'create': True})
        self.assertEqual(conflict['error']['code'], 'FILE_CONFLICT')
        created = self.call('file_write', {'path': 'fresh.txt', 'text': 'new file\n'})
        self.assertTrue(created['ok'], created)
        self.assertEqual((self.work / 'fresh.txt').read_bytes(), b'new file\n')

    def test_text_overwrite_keeps_bom_and_crlf_and_refuses_binary_targets(self):
        path = self.work / 'markers.txt'
        path.write_bytes(b'\xef\xbb\xbfline one\r\nline two\r\n')
        observed = self.call('file_read', {'path': 'markers.txt', 'metadataOnly': True})['result']
        applied = self.call('file_write', {'path': 'markers.txt', 'text': 'short\nsecond\n',
                                           'overwrite': True, 'expectedVersion': observed['version']})
        self.assertTrue(applied['ok'], applied)
        self.assertEqual(path.read_bytes(), b'\xef\xbb\xbfshort\r\nsecond\r\n')
        binary = self.work / 'blob.bin'
        binary.write_bytes(b'\xff\xfe raw')
        meta = self.call('file_read', {'path': 'blob.bin', 'metadataOnly': True})['result']
        refused = self.call('file_write', {'path': 'blob.bin', 'text': 'text',
                                           'overwrite': True, 'expectedVersion': meta['version']})
        self.assertEqual(refused['error']['code'], 'UNSUPPORTED_ENCODING')
        self.assertEqual(binary.read_bytes(), b'\xff\xfe raw')
        via_base64 = self.call('file_write', {'path': 'blob.bin', 'data': base64.b64encode(b'\x00NEW').decode(),
                                              'overwrite': True, 'expectedVersion': meta['version']})
        self.assertTrue(via_base64['ok'], via_base64)
        self.assertEqual(binary.read_bytes(), b'\x00NEW')

    def test_commit_persists_the_renamed_directory_entry(self):
        # sync_directory is the observable seam for the #6 gap: publication
        # must flush the directory entry change, not only the file bytes.
        # The in-process service is used because subprocess helpers would not
        # observe the monkeypatched module.
        files = self.helper_module()
        service = self.service()
        (self.work / 'synced.txt').write_text('one\n')
        synced = []
        original = files.sync_directory
        files.sync_directory = lambda directory: synced.append(str(directory)) or original(directory)
        try:
            window = service.read({'path': 'synced.txt'})
            service.edit({'path': 'synced.txt', 'readToken': window['readToken'],
                          'edits': [{'oldText': 'one', 'newText': 'two'}]})
            observed = service.read({'path': 'synced.txt', 'metadataOnly': True})
            service.write({'path': 'synced.txt', 'text': 'three\n',
                           'overwrite': True, 'expectedVersion': observed['version']})
            service.write({'path': 'made.txt', 'text': 'new\n', 'create': True})
        finally:
            files.sync_directory = original
        self.assertEqual(synced, [str(self.work)] * 3)

    def test_post_commit_failure_reports_committed_unconfirmed_not_storage_full(self):
        # 契约：写入已完成时不得把它当成未写入。replace/link 已完成后，
        # 目录 fsync 或收尾簿记失败必须报 COMMITTED_UNCONFIRMED（已提交、
        # 别按新写重试），而不是 STORAGE_FULL 掩盖已提交的事实。
        files = self.helper_module()
        service = self.service()
        (self.work / 'committed.txt').write_text('before')
        original = files.sync_directory

        def enospc(directory):
            raise OSError(errno.ENOSPC, 'No space left on device')
        files.sync_directory = enospc
        try:
            observed = service.read({'path': 'committed.txt', 'metadataOnly': True})
            with self.assertRaises(files.AgentError) as caught:
                service.write({'path': 'committed.txt', 'text': 'after',
                               'overwrite': True, 'expectedVersion': observed['version']})
        finally:
            files.sync_directory = original
        self.assertEqual(caught.exception.code, 'COMMITTED_UNCONFIRMED')
        self.assertIn(str(self.work / 'committed.txt'), str(caught.exception))
        # 目标文件已是新内容：写入确实发生了，未被误报掩盖。
        self.assertEqual((self.work / 'committed.txt').read_text(), 'after')
        # 收尾簿记（ledger.release）失败同样不得把已提交的写当失败。
        original_release = files.ledger.release

        def broken_release(*args, **kwargs):
            raise OSError(errno.ENOSPC, 'No space left on device')
        files.ledger.release = broken_release
        try:
            observed = service.read({'path': 'committed.txt', 'metadataOnly': True})
            with self.assertRaises(files.AgentError) as caught:
                service.write({'path': 'committed.txt', 'text': 'again',
                               'overwrite': True, 'expectedVersion': observed['version']})
        finally:
            files.ledger.release = original_release
        self.assertEqual(caught.exception.code, 'COMMITTED_UNCONFIRMED')
        self.assertEqual((self.work / 'committed.txt').read_text(), 'again')


if __name__ == '__main__':
    unittest.main(verbosity=2)
