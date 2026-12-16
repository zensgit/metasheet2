"""Offline tests of the MLX adapter using an in-memory tokenizer and fake logits."""
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

from qian_mlx import MlxLetters, _allowed_ids, _letter_pieces


LETTERS = 'ABCDEFGHIJKZ'


class GrammarTests(unittest.TestCase):
    def test_only_literal_answer_pieces_fit_the_remaining_length(self):
        vocab = list(LETTERS) + ['ABC', 'AB', '', ' A', 'ĠZ', 'L', 'a', 'K\n', 'ZZ', 'AA', 'BB']
        tokenizer = Mock(all_special_ids=[20], eos_token_ids={21})
        tokenizer.get_vocab.return_value = {piece: i for i, piece in enumerate(vocab)}
        tokenizer.decode.side_effect = lambda ids: ' BB' if ids == [22] else vocab[ids[0]]
        pieces = _letter_pieces(tokenizer)
        self.assertEqual(_allowed_ids(pieces, 0), [])
        self.assertEqual(_allowed_ids(pieces, 1), list(range(12)))
        self.assertEqual(_allowed_ids(pieces, 2), [*range(12), 13])
        self.assertEqual(_allowed_ids(pieces, 3), list(range(14)))

    def test_missing_single_letter_fails_closed(self):
        tokenizer = Mock(all_special_ids=[], eos_token_ids=set())
        tokenizer.get_vocab.return_value = {'AB': 0}
        tokenizer.decode.return_value = 'AB'
        with self.assertRaises(ValueError):
            _letter_pieces(tokenizer)

    def test_missing_model_path_stops_before_import_or_download(self):
        with tempfile.TemporaryDirectory() as directory:
            with self.assertRaises(FileNotFoundError):
                MlxLetters(Path(directory) / 'missing')


class Array(list):
    """Only the indexing operations needed by the constrained decoder."""
    def __getitem__(self, key):
        if isinstance(key, list):
            return [list.__getitem__(self, i) for i in key]
        if key is None or key == (0, -1):
            return self
        if isinstance(key, tuple):
            key = key[1]
        item = list.__getitem__(self, key)
        if isinstance(key, slice):
            return Array(item)
        return SimpleNamespace(item=lambda: item)


class LocalMlxTests(unittest.TestCase):
    def test_constrained_generation_and_independent_requests(self):
        vocab = list(LETTERS) + ['AB', 'ABC', '@', '<eos>']
        tokenizer = Mock(all_special_ids=[15], eos_token_ids={15})
        tokenizer.get_vocab.return_value = {piece: i for i, piece in enumerate(vocab)}
        tokenizer.decode.side_effect = lambda ids: ''.join(vocab[i] for i in ids)
        tokenizer.apply_chat_template.side_effect = lambda turns, **kw: [0] * (1 + len(turns[0]['content']))
        # Highest logits belong to excluded tokens, then multi-letter pieces.
        network = Mock(return_value=Array(range(len(vocab))))
        load_model = Mock(return_value=(network, {'eos_token_id': 15}))
        load_tokenizer = Mock(return_value=tokenizer)
        fresh = Mock(side_effect=lambda model: [])
        core = SimpleNamespace(array=Array, argmax=lambda scores: scores.index(max(scores)), eval=Mock())
        modules = {
            'mlx': SimpleNamespace(core=core), 'mlx.core': core,
            'mlx_lm.utils': SimpleNamespace(load_model=load_model),
            'mlx_lm.tokenizer_utils': SimpleNamespace(load=load_tokenizer),
            'mlx_lm.models.cache': SimpleNamespace(make_prompt_cache=fresh),
        }
        with tempfile.TemporaryDirectory() as tmp, patch.dict(sys.modules, modules), \
                patch('socket.socket.connect', side_effect=AssertionError('Unexpected network request')):
            model = MlxLetters(Path(tmp))
            load_model.assert_called_once_with(Path(tmp), trust_remote_code=False)
            load_tokenizer.assert_called_once_with(
                Path(tmp), {'local_files_only': True, 'trust_remote_code': False}, eos_token_ids=15)
            self.assertEqual(model.infer('ABC', 4), (
                'ABCZ', {'prompt_tokens': 4, 'completion_tokens': 2},
            ))
            self.assertEqual(model.infer('A' * 2050, 5), (
                'ABCAB', {'prompt_tokens': 2051, 'completion_tokens': 2},
            ))
            self.assertEqual(model.infer('B', 1), (
                'Z', {'prompt_tokens': 2, 'completion_tokens': 1},
            ))
            self.assertEqual(model.infer('ABC', 4, choices='Z')[0], 'ZZZZ')
            self.assertEqual(fresh.call_count, 4)
            self.assertEqual(core.eval.call_count, 5)
            for domain in ('AB', 'YZA', [], ''):
                with self.assertRaises(ValueError):
                    model.infer('ABC', 1, choices=domain)
            for count in (0, -1, True, 1.5):
                with self.assertRaises(ValueError):
                    model.infer('A', count)
            tokenizer.decode.side_effect = lambda ids: 'A'
            with self.assertRaisesRegex(RuntimeError, 'letter grammar'):
                model.infer('ABC', 1, choices='Z')


if __name__ == '__main__':
    unittest.main()
