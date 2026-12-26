"""The village tool on a box whose community has no EdgeOS features (av-events' one read, `_pray.box_credential`: no
EdgeOS key and `AV_COMMUNITY_FEATURES_OFF` exactly "1"), reached by Hermes's module name for av-events.

- A call from anywhere but the owner's private Telegram chat (a web chat, a group, a delegated child, an ordinary cron
  run) answers av-events' words for such a box, `{"error": "community_unavailable", "message": "Not available in this
  community."}`, where every box today answers `private_owner_chat_required`.
- A call from the owner's private Telegram chat goes on exactly as today (a mini-app installed there still works).
- Every other box, and av-events missing or its read failing: today's answers byte for byte.
- The tool is registered with SCHEMA, the literal, on every box (the class-diff extractor reads the registration).
Offline; all data invented."""
import contextlib
import importlib
import importlib.util
import json
import os
from pathlib import Path
import sys
import types
import unittest
from unittest.mock import Mock, patch

fixture = sys.modules.get('village_bridge_test_fixture')
if fixture is None:
    _spec = importlib.util.spec_from_file_location('village_bridge_test_fixture', Path(__file__).with_name('test_bridge.py'))
    fixture = importlib.util.module_from_spec(_spec)
    sys.modules[_spec.name] = fixture
    _spec.loader.exec_module(fixture)
bridge, mini = fixture.bridge, fixture.mini

AV_EVENTS = Path(__file__).resolve().parents[2] / 'av-events'
REFUSAL = '{"error": "private_owner_chat_required"}'
UNAVAILABLE = '{"error": "community_unavailable", "message": "Not available in this community."}'


@contextlib.contextmanager
def av_events():
    """av-events' real modules under Hermes's module name, as a box loads them (taken out again after)."""
    with patch.dict(sys.modules):
        if 'hermes_plugins.av_events' not in sys.modules:
            parent = types.ModuleType('hermes_plugins')
            parent.__path__ = []
            package = types.ModuleType('hermes_plugins.av_events')
            package.__path__ = [str(AV_EVENTS)]
            sys.modules['hermes_plugins'] = parent
            sys.modules['hermes_plugins.av_events'] = package
        importlib.import_module('hermes_plugins.av_events._core')
        yield importlib.import_module('hermes_plugins.av_events._pray')


@contextlib.contextmanager
def no_av_events():
    """A process where av-events cannot be imported under Hermes's module name. Made here, not assumed: another plugin's
    suite earlier in the same run can leave `hermes_plugins.av_events` loaded."""
    gone = {name: None for name in list(sys.modules) if name == 'hermes_plugins.av_events' or name.startswith('hermes_plugins.av_events.')}
    gone.update({'hermes_plugins.av_events': None, 'hermes_plugins.av_events._pray': None, 'hermes_plugins.av_events._core': None})
    with patch.dict(sys.modules, gone):
        yield


def features_off(**extra):
    """The box's marker, as the control plane writes it, and no EdgeOS key."""
    values = {'AV_COMMUNITY_FEATURES_OFF': '1', **extra}
    return patch.dict(os.environ, values)


class VillageToolCommunityOff(unittest.TestCase):
    call = fixture.BridgeTest.call

    def raw(self, args=None):
        return bridge.handle(args if args is not None else {'operation': 'gold-stars.quota'})

    def setUp(self):  # the bridge suite's harness, then this suite's environment
        fixture.BridgeTest.setUp(self)
        env = patch.dict(os.environ, {})
        env.start()
        self.addCleanup(env.stop)
        os.environ.pop('EDGEOS_API_KEY', None)
        os.environ.pop('AV_COMMUNITY_FEATURES_OFF', None)

    def web_chat(self):
        """A web chat session (Hermes's relay platform): not a private Telegram chat."""
        self.sc._VAR_MAP['HERMES_SESSION_PLATFORM'].set('relay')
        self.sc._VAR_MAP['HERMES_SESSION_CHAT_TYPE'].set('dm')

    # ---- features on: today ---------------------------------------------------------------------------------------

    def test_features_on_a_web_chat_is_todays_refusal_byte_for_byte(self):
        self.web_chat()
        with av_events():
            self.assertEqual(self.raw(), REFUSAL)
            self.assertEqual(self.raw({'operation': 'rolodex.search', 'query': 'Kai'}), REFUSAL)
        with no_av_events():
            self.assertEqual(self.raw(), REFUSAL)
        self.transport.assert_not_called()

    def test_features_on_the_private_telegram_chat_is_today(self):
        today = self.raw()
        with av_events():
            self.assertEqual(self.raw(), today)
        self.assertNotIn('error', json.loads(today))

    def test_a_key_wins_over_the_marker(self):
        self.web_chat()
        with av_events(), features_off(EDGEOS_API_KEY='placeholder-key'):
            self.assertEqual(self.raw(), REFUSAL)

    def test_the_marker_must_be_exactly_1(self):
        # As av-events reads it (`_core.env` strips the value): "1", nothing else.
        self.web_chat()
        for value in ('true', 'on', '01', '0', ''):
            with av_events(), patch.dict(os.environ, {'AV_COMMUNITY_FEATURES_OFF': value}):
                self.assertEqual(self.raw(), REFUSAL, value)

    # ---- features off ---------------------------------------------------------------------------------------------

    def test_features_off_a_web_chat_answers_the_communitys_words(self):
        self.web_chat()
        with av_events() as pray, features_off():
            self.assertEqual(json.loads(UNAVAILABLE), {'error': pray.COMMUNITY_UNAVAILABLE_CODE, 'message': pray.COMMUNITY_UNAVAILABLE})
            for args in ({'operation': 'gold-stars.quota'}, {'operation': 'rolodex.search', 'query': 'Kai'},
                         {'operation': 'forkicks.menu'}, {'operation': 'not.an.operation'}, {}):
                self.assertEqual(self.raw(args), UNAVAILABLE, args)
            self.assertEqual(bridge.handle('not a dict'), UNAVAILABLE)
        self.transport.assert_not_called()

    def test_features_off_from_the_marker_in_the_box_env_file(self):
        self.web_chat()
        Path(self.tmp.name, '.env').write_text('AV_COMMUNITY_FEATURES_OFF=1\n')
        with av_events():
            self.assertEqual(self.raw(), UNAVAILABLE)

    def test_features_off_anywhere_but_the_private_telegram_chat(self):
        with av_events(), features_off():
            # A Telegram group.
            token = self.sc._VAR_MAP['HERMES_SESSION_CHAT_TYPE'].set('group')
            self.assertEqual(self.raw(), UNAVAILABLE)
            self.sc._VAR_MAP['HERMES_SESSION_CHAT_TYPE'].reset(token)
            # An ordinary cron run.
            token = self.sc._VAR_MAP['HERMES_CRON_SESSION'].set('evening')
            self.assertEqual(self.raw(), UNAVAILABLE)
            self.sc._VAR_MAP['HERMES_CRON_SESSION'].reset(token)
            # A delegated child.
            with patch.object(self.delegation, 'is_delegated_child_context', lambda: True):
                self.assertEqual(self.raw(), UNAVAILABLE)
        self.transport.assert_not_called()

    def test_features_off_the_private_telegram_chat_goes_on_as_today(self):
        today = self.raw()
        with av_events(), features_off():
            self.assertEqual(self.raw(), today)
            self.assertNotIn('error', json.loads(self.raw({'operation': 'rolodex.search', 'query': 'Kai'})))
            # Its own refusal for another Telegram user is today's too.
            self.sc._VAR_MAP['HERMES_SESSION_USER_ID'].set('99')
            self.sc._VAR_MAP['HERMES_SESSION_CHAT_ID'].set('99')
            self.assertEqual(self.raw(), REFUSAL)
        self.assertEqual(self.transport.call_count, 3)

    def test_features_off_a_managed_run_goes_on_as_today(self):
        self.web_chat()
        managed = {'SESSION_KEY': 'cron_x', 'MESSAGE_ID': 'task', 'USER_ID': '42', 'MANAGED_ZZZ': True}
        with av_events(), features_off(), patch.object(bridge, 'managed_context', return_value=managed):
            self.assertNotIn('community_unavailable', self.raw({'operation': 'gold-stars.quota'}))

    # ---- a read that fails is today --------------------------------------------------------------------------------

    def test_a_failed_read_is_todays_refusal(self):
        self.web_chat()
        with features_off():
            with no_av_events():
                self.assertEqual(self.raw(), REFUSAL)
                with self.assertRaises(ImportError):
                    importlib.import_module('hermes_plugins.av_events._pray')
            for broken in (
                Mock(side_effect=RuntimeError('boom')),
                Mock(return_value=None),
                Mock(return_value=('', 'community_unavailable')),
            ):
                pray = types.ModuleType('hermes_plugins.av_events._pray')
                pray.box_credential = broken
                pray.COMMUNITY_UNAVAILABLE_CODE = 'community_unavailable'
                pray.COMMUNITY_UNAVAILABLE = None if broken.return_value == ('', 'community_unavailable') else 'x'
                with patch.dict(sys.modules, {'hermes_plugins.av_events._pray': pray}):
                    self.assertEqual(self.raw(), REFUSAL)

    def test_every_box_registers_the_literal_schema(self):
        os.environ.pop('TELEGRAM_BOT_TOKEN', None)
        with av_events(), features_off(), patch.object(bridge, '_REGISTERED', False), patch.object(bridge, '_gateway_argv', return_value=[]):
            ctx = types.SimpleNamespace(register_tool=Mock())
            bridge.register(ctx)
        self.assertIs(ctx.register_tool.call_args.kwargs['schema'], bridge.SCHEMA)


if __name__ == '__main__':
    unittest.main()
