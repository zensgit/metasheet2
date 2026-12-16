"""Offline synthetic tests. Run directly with Python, with or without mlx-lm."""

import json
import tempfile
import unittest
from importlib.util import find_spec
from pathlib import Path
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


def _make_checkpoint(directory, architecture):
    """One-layer 4-bit Qwen with deterministic logits, built entirely in tmp."""
    import mlx.core as mx
    import mlx.nn as nn
    from mlx.utils import tree_map
    from tokenizers import Tokenizer, decoders, models

    vocab = list(LETTERS) + ['AB', 'ABC', '@', '<eos>']
    config = {
        'model_type': architecture.__name__.split('.')[-1],
        'hidden_size': 64, 'head_dim': 64, 'intermediate_size': 64,
        'num_hidden_layers': 1, 'num_attention_heads': 1, 'num_key_value_heads': 1,
        'rms_norm_eps': 1e-6, 'max_position_embeddings': 4096, 'rope_theta': 10000,
        'tie_word_embeddings': True, 'vocab_size': len(vocab), 'eos_token_id': 15,
        'quantization': {'group_size': 64, 'bits': 4},
    }
    model = architecture.Model(architecture.ModelArgs.from_dict(config))
    model.update(tree_map(mx.zeros_like, model.parameters()))
    model.model.norm.weight = mx.ones((64,))
    # Tied embeddings rank <eos>, @, ABC, AB, Z, ... in descending order.
    rank = mx.arange(1, len(vocab) + 1, dtype=mx.float32)
    model.model.embed_tokens.weight = rank[:, None] * mx.ones((len(vocab), 64))
    nn.quantize(model, **config['quantization'])
    model.save_weights(str(directory / 'model.safetensors'))
    (directory / 'config.json').write_text(json.dumps(config))

    tokenizer = Tokenizer(models.BPE({piece: i for i, piece in enumerate(vocab)}, merges=[]))
    tokenizer.decoder = decoders.ByteLevel()
    tokenizer.save(str(directory / 'tokenizer.json'))
    template = (
        "{% if messages|length != 1 or messages[0].role != 'user' "
        "or enable_thinking is not false or not add_generation_prompt %}"
        "{{ raise_exception('unexpected chat configuration') }}{% endif %}"
        "{{ messages[0].content }}@"
    )
    (directory / 'tokenizer_config.json').write_text(json.dumps({
        'tokenizer_class': 'PreTrainedTokenizerFast',
        'chat_template': template, 'eos_token': '<eos>',
    }))


@unittest.skipUnless(find_spec('mlx') and find_spec('mlx_lm'), 'optional MLX runtime')
class LocalMlxTests(unittest.TestCase):
    def test_constrained_generation_and_independent_requests(self):
        from mlx_lm.models import cache, qwen2, qwen3

        for architecture in (qwen2, qwen3):
            with self.subTest(model=architecture.__name__), tempfile.TemporaryDirectory() as tmp:
                _make_checkpoint(Path(tmp), architecture)
                with patch('socket.socket.connect', side_effect=AssertionError('network')) as connect:
                    model = MlxLetters(Path(tmp))
                    with patch.object(cache, 'make_prompt_cache', wraps=cache.make_prompt_cache) as fresh:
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
                    for domain in ('AB', 'YZA', [], ''):
                        with self.assertRaises(ValueError):
                            model.infer('ABC', 1, choices=domain)
                    for count in (0, -1, True, 1.5):
                        with self.assertRaises(ValueError):
                            model.infer('A', count)
                    connect.assert_not_called()


if __name__ == '__main__':
    unittest.main()
