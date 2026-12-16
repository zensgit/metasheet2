"""Check purchase paraphrases without calling any external provider."""
import unittest

from qian_board import local_board_intent
from qian_semantics import board_task


def local(question):
    return local_board_intent(*board_task(question))


class PurchaseLanguage(unittest.TestCase):
    def test_reply_context_and_negative_predicates(self):
        for question in [
            '早会要点下名，外购还没个回话的有几条？',
            '采购那边欠个答复的，能让我看一下吗？',
            '我准备向领导汇报一下，外购件哪几个没回信？',
            'Can I see the items where procurement has not put in a response?',
            'Which items are we owed an answer by purchasing?',
        ]:
            with self.subTest(question=question):
                self.assertEqual(local(question), 'unanswered_purchases')

    def test_completion_predicates(self):
        for question in [
            '哪些东西采购还没办利索？', '外购里还有哪些条目仍在办理中？',
            '哪些项没有采购完？', '采购还有哪些还不算完工？',
            "Show the purchasing items that aren't marked as done.",
            'Could you list the procurement rows still to be completed?',
            'Which tasks does procurement still have to finish?',
        ]:
            with self.subTest(question=question):
                self.assertEqual(local(question), 'unfinished_purchases')

    def test_supplier_date_and_actions_cannot_be_elided(self):
        for question in [
            '交班前想把采购没回话的催一下。', '交班前想把采购没回话的都改成已回复。',
            '我准备跟主管报一下，供应商示例丙的哪些外购件还欠个回复？',
            '帮我瞄下外购的反馈，哪几个没回？只看加急的。',
            '采购下周有哪些仍在办理中？', '哪些零件还没采购完？按供应商分组。',
            'Can I see the items where procurement has not put in a response? Send the list.',
            'Could you list the procurement rows still to be completed tomorrow?',
        ]:
            with self.subTest(question=question):
                self.assertEqual(local(question), 'clarify')

    def test_unknown_qualifiers_do_not_gain_a_direct_read(self):
        for question in [
            '供应商示例丙的哪些件还没采购完？', '铜管还有哪些采购没办利索？',
            'Which purchasing tasks for Atlas aren’t marked complete?',
            'Which items are we owed a response by purchasing for Atlas?',
        ]:
            with self.subTest(question=question):
                self.assertIn(local(question), ('clarify', None))


if __name__ == '__main__':
    unittest.main()
