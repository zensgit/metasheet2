"""Read-only BOM paraphrases and restrictions, independent of the benchmark."""
import unittest

from qian_board import local_board_intent
from qian_semantics import board_task


class CatalogAndRevision(unittest.TestCase):
    def check(self, expected, questions):
        for question in questions:
            with self.subTest(question=question):
                self.assertEqual(local_board_intent(*board_task(question)), expected)

    def test_missing_master_records(self):
        self.check('missing_components', [
            '核对物料主档时发现 BOM 拉不动，哪些子件未建过档？',
            '这次无法拉取，哪些部件在零件库里仍没找到？',
            'BOM 列出的料号，哪些在主数据里没找到？',
            'Which parts cannot our system locate in the BOM?',
            'Which BOM references was it unable to match in our catalog?',
        ])

    def test_reviews_after_revision(self):
        self.check('bom_review_candidates', [
            '物料清单修过，哪些记录要校核？',
            '改过版的 BOM，哪些备料行需要再过一眼？',
            '新版 BOM 里建议复查的备料记录有哪些？',
            'For our update, which stock prep rows need a second pass after the BOM revision?',
            'What should I review after a new BOM comes out?',
        ])

    def test_reference_and_material_limits(self):
        self.check('clarify', [
            'BOM-82 修过，哪些行要校核？',
            '图号 226 的 BOM 更新后，哪些行要校核？',
            '改版后 BOM 中哪些轴承备料行需校核？',
            '哪些轴承子件在 BOM 拉取时还没建过档？',
            '哪些电气组负责的零件在主档里没找到而阻碍 BOM 拉取？',
            'Which steel components cannot the system locate in the BOM?',
            'Which housing prep rows need another pass after the BOM revision?',
            'Which material prep lines need a second pass after the BOM revision for assembly X82?',
            'Which components cannot the system locate in BOM 356?',
            'Which references in BOM-A38 are absent from the catalog?',
        ])

    def test_lookups_do_not_authorize_actions(self):
        self.check('clarify', [
            '核对零件档案时发现 BOM 有没建过档的，全都帮我补建。',
            '哪些 BOM 物料在主档里没找到，能帮我建一下吗？',
            '请把这些备料行校核一遍，BOM 修过了。',
            'For my update, update the prep rows after the BOM change.',
            '帮我把新版 BOM 里建议复查的备料行删掉。',
            '新版 BOM 哪些子件没建档，哪些行待复查？',
            '仓库里现有库存满足新版 BOM 用量吗？',
        ])


if __name__ == '__main__':
    unittest.main()
