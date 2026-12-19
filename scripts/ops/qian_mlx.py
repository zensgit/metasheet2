"""Local MLX inference with a fixed-length answer grammar."""

from pathlib import Path


_LETTERS = frozenset('ABCDEFGHIJKZ')


def _letter_pieces(tokenizer) -> dict[int, str]:
    # The byte-level BPE spells ASCII letters literally. A leading space
    # has a separate marker and must not be stripped to admit the token.
    special = set(tokenizer.all_special_ids) | tokenizer.eos_token_ids
    pieces = {
        token_id: piece
        for piece, token_id in tokenizer.get_vocab().items()
        if piece and _LETTERS.issuperset(piece) and token_id not in special
        and tokenizer.decode([token_id]) == piece
    }
    if not _LETTERS.issubset(pieces.values()):
        raise ValueError('Tokenizer cannot represent every single answer letter')
    return pieces


def _allowed_ids(pieces: dict[int, str], remaining: int) -> list[int]:
    # Preserve full-vocabulary argmax tie breaking.
    return sorted(token_id for token_id, piece in pieces.items() if len(piece) <= remaining)


class MlxLetters:
    def __init__(self, model_dir: Path):
        if not model_dir.is_dir():
            raise FileNotFoundError('Expected a local MLX model directory')

        # These path-only loaders bypass mlx_lm.load's Hub download fallback.
        from mlx_lm.tokenizer_utils import load as load_tokenizer
        from mlx_lm.utils import load_model

        self._model, config = load_model(model_dir, trust_remote_code=False)
        self._tokenizer = load_tokenizer(
            model_dir,
            {'local_files_only': True, 'trust_remote_code': False},
            eos_token_ids=config.get('eos_token_id'),
        )
        self._pieces = _letter_pieces(self._tokenizer)

    def infer(self, content: str, count: int, *, choices=None) -> tuple[str, dict]:
        if type(count) is not int or count <= 0:
            raise ValueError('Expected a positive integer letter count')
        pieces = self._pieces
        domain = _LETTERS
        if choices is not None:
            if not isinstance(choices, str) or 'Z' not in choices or not _LETTERS.issuperset(choices):
                raise ValueError('Invalid board candidates')
            domain = frozenset(choices)
            pieces = {k: v for k, v in pieces.items() if domain.issuperset(v)}

        import mlx.core as mx
        from mlx_lm.models.cache import make_prompt_cache

        prompt = self._tokenizer.apply_chat_template(
            [{'role': 'user', 'content': content}],
            tokenize=True, add_generation_prompt=True, enable_thinking=False,
        )
        if not prompt:
            raise ValueError('Empty chat prompt')

        cache = make_prompt_cache(self._model)
        inputs = mx.array(prompt)
        # Prefill as in mlx_lm.generate_step. Only the final prompt token
        # needs output logits, even when a prompt spans multiple chunks.
        while len(inputs) > 1:
            size = min(2048, len(inputs) - 1)
            self._model(inputs[None, :size], cache=cache)
            mx.eval([layer.state for layer in cache])
            inputs = inputs[size:]

        generated = []
        remaining = count
        while remaining:
            logits = self._model(inputs[None], cache=cache)[0, -1]
            allowed = mx.array(_allowed_ids(pieces, remaining))
            token_id = allowed[mx.argmax(logits[allowed])].item()
            generated.append(token_id)
            remaining -= len(self._pieces[token_id])
            inputs = mx.array([token_id])

        answer = self._tokenizer.decode(generated)
        if len(answer) != count or not domain.issuperset(answer):
            raise RuntimeError('Decoded answer violates the letter grammar')
        return answer, {'prompt_tokens': len(prompt), 'completion_tokens': len(generated)}
