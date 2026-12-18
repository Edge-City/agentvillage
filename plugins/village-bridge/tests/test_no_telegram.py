"""A box that offers no Telegram: the approval instructions without the approvals bot and its link, nothing added.

The read is av-events' one `_core.telegram_offered` (a non-empty `TELEGRAM_BOT_TOKEN`), reached by Hermes's module name
`hermes_plugins.av_events._core`, as this plugin reaches av-events' approval client. Every box today (Telegram
present), and av-events missing, older or failing, gets today's words byte for byte. Offline; all data invented."""
import importlib.util
import io
import json
import os
from pathlib import Path
import sys
import tempfile
import types
import unittest
from unittest.mock import Mock, patch
from urllib.error import HTTPError

fixture = sys.modules.get('village_bridge_test_fixture')
if fixture is None:
    _spec = importlib.util.spec_from_file_location('village_bridge_test_fixture', Path(__file__).with_name('test_bridge.py'))
    fixture = importlib.util.module_from_spec(_spec)
    sys.modules[_spec.name] = fixture
    _spec.loader.exec_module(fixture)
bridge, mini = fixture.bridge, fixture.mini
mc = sys.modules['village_bridge._mini_app_card']

# av-events' real `_core.py` (standard library only), under a private name.
_core_spec = importlib.util.spec_from_file_location('village_bridge_test_av_events_core',
                                                    Path(__file__).resolve().parents[2] / 'av-events' / '_core.py')
REAL_CORE = importlib.util.module_from_spec(_core_spec)
_core_spec.loader.exec_module(REAL_CORE)
CORE_NAME = 'hermes_plugins.av_events._core'

LINK = ' End that message with this line on its own: "Open approvals chat: https://t.me/AgentVillageApprovalsBot".'
TODAY = {
    'APPROVE_IN_BOT': (
        'Ask the owner to approve this exact Gold Star on its card in the approvals bot, then retry gold-stars.send with '
        'this SAME draftId. Never prepare a new preview to retry. Chat consent alone cannot authorize sending.' + LINK),
    'ORDER_APPROVE_IN_BOT': (
        'Ask the owner to approve this exact For Kicks order on its card in the approvals bot, then retry '
        'forkicks.order.confirm with this SAME draftId. Never prepare another order to retry an uncertain confirm.' + LINK),
    'ORDER_PLACED_ON_APPROVAL': (
        "The approval card for this exact For Kicks order was handed to the owner's approvals bot (its delivery is not "
        "confirmed). Show the preview, then tell the owner: \"I've sent your approval card to your approvals bot; tap "
        "Approve there and I'll place it. If no card arrives within a minute, tell me and I'll check.\"" + LINK +
        " When they approve, it is placed automatically and they get one message in this chat; do not announce it again. "
        "Never ask for a yes in chat, and never say it was placed before a receipt. To check, call forkicks.order.confirm "
        "with this SAME draftId (it never sends a second card); never prepare another order."),
    'ACTION_APPROVE_IN_BOT': (
        'Ask the owner to approve this exact action on its card in the approvals bot, then retry the same operation with '
        'this SAME draftId. Never prepare another draft to retry an uncertain confirm.' + LINK),
    'ACTION_PLACED_ON_APPROVAL': (
        "The approval card for this exact action is in the owner's approvals bot. Tell the owner: \"I'll do it as soon as "
        "you approve.\"" + LINK + " When they approve, it runs automatically and they get a message in this chat; never "
        "ask them to approve or confirm here, and never claim it was done before a receipt. If they ask later, retry the "
        "same operation with this SAME draftId; never prepare another draft."),
}
NO_TELEGRAM = {
    'APPROVE_IN_BOT': (
        'Ask the owner to approve this exact Gold Star on its card, then retry gold-stars.send with this SAME draftId. '
        'Never prepare a new preview to retry. Chat consent alone cannot authorize sending.'),
    'ORDER_APPROVE_IN_BOT': (
        'Ask the owner to approve this exact For Kicks order on its card, then retry forkicks.order.confirm with this '
        'SAME draftId. Never prepare another order to retry an uncertain confirm.'),
    'ORDER_PLACED_ON_APPROVAL': (
        "The approval card for this exact For Kicks order was handed to the owner (its delivery is not confirmed). Show "
        "the preview, then tell the owner: \"I've sent your approval card; tap Approve and I'll place it. If no card "
        "arrives within a minute, tell me and I'll check.\" When they approve, it is placed automatically and they get "
        "one message in this chat; do not announce it again. Never ask for a yes in chat, and never say it was placed "
        "before a receipt. To check, call forkicks.order.confirm with this SAME draftId (it never sends a second card); "
        "never prepare another order."),
    'ACTION_APPROVE_IN_BOT': (
        'Ask the owner to approve this exact action on its card, then retry the same operation with this SAME draftId. '
        'Never prepare another draft to retry an uncertain confirm.'),
    'ACTION_PLACED_ON_APPROVAL': (
        "Tell the owner: \"I'll do it as soon as you approve.\" When they approve, it runs automatically and they get a "
        "message in this chat; never ask them to approve or confirm here, and never claim it was done before a receipt. "
        "If they ask later, retry the same operation with this SAME draftId; never prepare another draft."),
}


def today(name):
    return getattr(mc if name.startswith('ACTION_') else mini, name)


def for_box(name):
    text = today(name)
    return mc.action_instruction_for_box(text) if name.startswith('ACTION_') else mini.instruction_for_box(text)


def core_says(value):
    """av-events loaded, its read answering `value` (or raising it, if it is an exception)."""
    core = types.ModuleType(CORE_NAME)

    def telegram_offered():
        if isinstance(value, BaseException):
            raise value
        return value

    core.telegram_offered = telegram_offered
    return patch.dict(sys.modules, {CORE_NAME: core})


def subsequence(short, long):
    rest = iter(long)
    return all(ch in rest for ch in short)


class Words(unittest.TestCase):
    def test_todays_constants_keep_todays_bytes(self):
        for name, text in TODAY.items():
            with self.subTest(name):
                self.assertEqual(today(name), text)
        self.assertEqual(mini.APPROVALS_CHAT_URL, 'https://t.me/AgentVillageApprovalsBot')

    def test_the_no_telegram_forms_are_pinned(self):
        forms = {**mini.NO_TELEGRAM_FORMS, **mc.ACTION_NO_TELEGRAM_FORMS}
        self.assertEqual(len(forms), 5)
        for name, text in NO_TELEGRAM.items():
            with self.subTest(name):
                self.assertEqual(forms[today(name)], text)

    def test_each_form_only_leaves_words_out_and_names_no_bot_or_link(self):
        for name, text in NO_TELEGRAM.items():
            with self.subTest(name):
                self.assertTrue(subsequence(text, TODAY[name]))
                self.assertLess(len(text), len(TODAY[name]))
                for word in ('t.me', 'approvals bot', 'approval bot', 'pprovals chat', 'Telegram', 'End that message'):
                    self.assertNotIn(word, text)
                self.assertIn('SAME draftId', text)


class TheRead(unittest.TestCase):
    def test_todays_box_keeps_todays_words(self):
        with core_says(True):
            for name in TODAY:
                self.assertEqual(for_box(name), TODAY[name])

    def test_no_telegram_gives_the_shorter_forms(self):
        with core_says(False):
            for name in TODAY:
                self.assertEqual(for_box(name), NO_TELEGRAM[name])

    def test_any_failure_keeps_todays_words(self):
        older = types.ModuleType(CORE_NAME)  # an older av-events: no telegram_offered
        cases = {'raises': core_says(RuntimeError('boom')), 'older av-events': patch.dict(sys.modules, {CORE_NAME: older}),
                 'not a bool': core_says(None)}
        for label, context in cases.items():
            with self.subTest(label), context:
                for name in TODAY:
                    self.assertEqual(for_box(name), TODAY[name])
        # av-events not loaded at all (no Hermes module by that name): today's words.
        with patch.dict(sys.modules):
            for name in [n for n in sys.modules if n == 'hermes_plugins' or n.startswith('hermes_plugins.')]:
                del sys.modules[name]
            self.assertTrue(mini.telegram_offered())
            for name in TODAY:
                self.assertEqual(for_box(name), TODAY[name])

    def test_other_instructions_are_never_touched(self):
        with core_says(False):
            for text in (mini.ORDER_CARD_NOT_RAISED, mc.ACTION_UNPINNED, mini.ORDER_STARTED_UNREAD, '', None, 7, ['x']):
                self.assertIs(mini.instruction_for_box(text), text)
                self.assertIs(mc.action_instruction_for_box(text), text)
            # One plugin's forms are not the other's.
            self.assertEqual(mini.instruction_for_box(mc.ACTION_APPROVE_IN_BOT), mc.ACTION_APPROVE_IN_BOT)
            self.assertEqual(mc.action_instruction_for_box(mini.APPROVE_IN_BOT), mini.APPROVE_IN_BOT)

    def test_the_read_is_av_events_own_through_its_token(self):
        with tempfile.TemporaryDirectory() as home, patch.dict(sys.modules, {CORE_NAME: REAL_CORE}), \
                patch.dict(os.environ, {'HERMES_HOME': home}):
            for value, offered in (('placeholder-token', True), ('', False), ('  ', False)):
                with self.subTest(value=value), patch.dict(os.environ, {'TELEGRAM_BOT_TOKEN': value}):
                    self.assertIs(mini.telegram_offered(), offered)
                    self.assertEqual(for_box('APPROVE_IN_BOT'), (TODAY if offered else NO_TELEGRAM)['APPROVE_IN_BOT'])
            os.environ.pop('TELEGRAM_BOT_TOKEN', None)
            self.assertIs(mini.telegram_offered(), False)
            Path(home, '.env').write_text('TELEGRAM_BOT_TOKEN=placeholder-token\n', encoding='utf-8')
            self.assertIs(mini.telegram_offered(), True)


class Sites(unittest.TestCase):
    """Each place an instruction leaves this plugin, on today's box and on one with no Telegram."""

    def test_gold_star_send_waiting_for_its_card(self):
        draft = '550e8400-e29b-41d4-a716-446655440000'
        preview = dict(appId='gold-stars', draftId=draft, attendeeId=draft, recipientName='Kai', note='Thanks',
                       visibility='named')
        ap = Mock()
        ap.propose.side_effect = lambda cls, key, summary, payload: types.SimpleNamespace(
            ok=True, doc=dict(ok=True, task='propose:' + 'a' * 32, decision='requested',
                              payload_hash=__import__('hashlib').sha256(payload.encode()).hexdigest()))
        ap.wait.return_value = types.SimpleNamespace(ok=False, doc={}, exit_code=6, status='requested')
        with patch.object(mini, 'approval_modules', return_value=ap):
            for says, name_map in ((True, TODAY), (False, NO_TELEGRAM)):
                with self.subTest(says=says), core_says(says):
                    self.assertEqual(mini.authorize_send(preview, draft)[1],
                                     {'error': 'approval_required', 'instruction': name_map['APPROVE_IN_BOT']})

    def test_the_apps_forkicks_approval_required(self):
        config = {'origin': 'https://agents.edgecity.live', 'token': 'not-logged'}
        opener = Mock()
        opener.open.side_effect = lambda *a, **k: (_ for _ in ()).throw(HTTPError(
            'https://agents.edgecity.live/api/v1/village-bridge/tool', 403, 'refused', {},
            io.BytesIO(json.dumps({'code': 'forkicks_approval_required', 'detail': 'not shown'}).encode())))
        with patch.object(bridge, 'build_opener', return_value=opener):
            for says, name_map in ((True, TODAY), (False, NO_TELEGRAM)):
                with self.subTest(says=says), core_says(says):
                    result = fixture.real_transport(config, {'operation': 'forkicks.order.confirm', 'draftId': 'd'})
                    self.assertEqual(result, {'error': 'forkicks_approval_required',
                                              'instruction': name_map['ORDER_APPROVE_IN_BOT']})

    def test_a_generic_apps_approval_required(self):
        for says, name_map in ((True, TODAY), (False, NO_TELEGRAM)):
            with self.subTest(says=says), core_says(says):
                self.assertEqual(bridge._generic_error({'error': 'mini_app_approval_required'}),
                                 {'error': 'mini_app_approval_required', 'instruction': name_map['ACTION_APPROVE_IN_BOT']})


if __name__ == '__main__':
    unittest.main()
