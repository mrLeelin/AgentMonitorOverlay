# SPDX-License-Identifier: AGPL-3.0-only
"""Run the Plane Bot state transition without importing a Plane installation."""

import ast
from html import unescape
from pathlib import Path
from re import fullmatch, sub
from types import SimpleNamespace as Record
import unittest
from unittest.mock import Mock


def load_definitions(namespace, filename, *names):
    # Execute the repository's workflow and state mapping with only their external dependencies stubbed.
    path = Path(__file__).with_name(filename)
    module = ast.parse(path.read_text(encoding="utf-8"), filename=str(path))
    module.body = [node for node in module.body if (
        isinstance(node, ast.FunctionDef) and node.name in names
        or isinstance(node, ast.Assign) and isinstance(node.targets[0], ast.Name) and node.targets[0].id in names
    )]
    exec(compile(module, str(path), "exec"), namespace)


class Comments(list):
    def filter(self, *conditions, **fields):
        def matches(row, field, value):
            name, _, lookup = field.partition("__")
            actual = getattr(row, name)
            if lookup == "gt":
                return actual > value
            if lookup == "contains":
                return value in actual
            return actual == value
        return Comments(row for row in self if all(matches(row, key, value) for key, value in fields.items())
                        and (not conditions or not row.external_source))

    def order_by(self, *_fields):
        return self

    def first(self):
        return next(iter(self), None)

    def exists(self):
        return bool(self)

    def iterator(self):
        return iter(self)


class Q:
    def __init__(self, **_fields):
        pass

    def __or__(self, _other):
        return self


class BoardProblem(Exception):
    pass


class PlaneBotWorkflowTest(unittest.TestCase):
    def setUp(self):
        self.project = Record(id="project", identifier="TEST")
        self.issue = Record(id="issue", state_id="doing", workspace_id="workspace", created_by_id="creator", sequence_id=3, name="Test issue")
        self.request = Record(user=Record(id="reviewer"), data={"resultId": "result", "text": "交付摘要"})
        self.states = [
            Record(id="doing", name="In Progress", group="started", default=True),
            Record(id="review", name="待验收", group="started", default=False),
            Record(id="done", name="Done", group="completed", default=False),
        ]
        self.issue.state = self.states[0]
        self.comments = Comments([Record(issue=self.issue, external_source="start", external_id="intake", actor_id="reviewer", created_at=1)])
        self.move = Mock()
        self.note = Mock(return_value=Record(id="delivery", comment_html="交付摘要"))
        self.notify = Mock()
        self.namespace = {
            "State": Record(objects=Record(filter=lambda **_: Record(order_by=lambda *_: self.states))),
            "IssueComment": Record(objects=self.comments), "Notification": Record(objects=Record(create=self.notify)),
            "check_bot_viewer": Mock(), "bot_result_id": lambda request: request.data["resultId"],
            "bot_result_text": lambda request: request.data["text"], "update_issue": self.move, "note": self.note,
            "Response": dict, "BoardProblem": BoardProblem, "BOT_DELIVERY_SOURCE": "delivery", "BOT_START_SOURCE": "start",
            "CREATOR_REVIEW_PROMPT": "请发起人验收",
            "BOT_QUESTION_SOURCE": "question", "fullmatch": fullmatch, "Q": Q,
            "unescape": unescape, "sub": sub, "strip_tags": lambda text: sub(r"<[^>]*>", "", text),
        }
        load_definitions(self.namespace, "amo_team_workflow.py", "ALIASES", "state_map")
        load_definitions(self.namespace, "amo_team_board.py", "bot_workflow", "bot_question", "notify_creator", "plain_text")

    def finish(self):
        return self.namespace["bot_workflow"](self.request, self.issue, self.project, "bot-finish")

    def test_engineering_acceptance_sends_issue_for_requester_review(self):
        for name in ("待验收", "待审核"):
            with self.subTest(name=name):
                self.states[1].name = name
                self.move.reset_mock()
                self.notify.reset_mock()
                self.assertEqual(self.finish(), {"id": "delivery"})
                self.move.assert_called_once_with(self.request, self.issue, self.project, {"state": "review"})
                self.notify.assert_called_once()
                self.assertEqual(self.notify.call_args.kwargs["data"]["issue"]["state_name"], name)

    def test_missing_review_state_leaves_issue_and_delivery_unchanged(self):
        self.states.pop(1)
        with self.assertRaisesRegex(BoardProblem, "待验收|待审核"):
            self.finish()
        self.move.assert_not_called()
        self.note.assert_not_called()
        self.notify.assert_not_called()

    def test_retry_returns_existing_receipt_without_moving_issue(self):
        self.comments.append(Record(issue=self.issue, external_source="delivery", external_id="result", actor_id="reviewer", id="previous"))
        self.assertEqual(self.finish(), {"id": "previous"})
        self.move.assert_not_called()
        self.note.assert_not_called()
        self.notify.assert_not_called()

    def test_question_notifies_once_and_uses_only_a_new_matching_creator_comment(self):
        question_id = "dec-41eac826-1d93-4182-9832-b640d4ca1369"
        self.request.data = {"questionId": question_id, "text": "请确认目标尺寸"}
        question = Record(issue=self.issue, id="question-comment", external_source="question", external_id=question_id,
                          actor_id="reviewer", created_at=3, comment_html="请确认目标尺寸")
        self.note.side_effect = lambda *_args, **_kwargs: self.comments.append(question) or question

        def check():
            return self.namespace["bot_question"](self.request, self.issue, self.project)

        def add_reply(id, actor, timestamp, text, source="", html=""):
            self.comments.append(Record(issue=self.issue, id=id, actor_id=actor, created_at=timestamp,
                                        comment_stripped=text, comment_html=html, external_source=source, external_id=None))

        self.assertEqual(check(), {"status": "waiting"})
        add_reply("too-old", "creator", 2, f"回复 {question_id}：过期")
        add_reply("other-user", "teammate", 4, f"回复 {question_id}：他人答复")
        add_reply("unrelated", "creator", 5, "另外一个问题")
        add_reply("empty", "creator", 6, f"回复 {question_id}： ")
        add_reply("external", "creator", 7, f"回复 {question_id}：机器人评论", "question")
        self.assertEqual(check(), {"status": "waiting"})
        add_reply("answer", "creator", 8, f"回复 {question_id}: A &amp; B竖版", html=f"<p>回复 {question_id}: A &amp; B</p><p>竖版</p>")
        self.assertEqual(check(), {"status": "answered", "commentId": "answer", "answer": "A & B\n竖版"})
        self.note.assert_called_once()
        self.assertFalse(self.note.call_args.kwargs["notify"])
        self.notify.assert_called_once()
        self.assertEqual(self.notify.call_args.kwargs["receiver_id"], "creator")
        self.move.assert_not_called()


if __name__ == "__main__":
    unittest.main()
