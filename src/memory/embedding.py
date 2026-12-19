"""Local Xenova/bge-small-zh-v1.5. Pipe protocol shared with embedding.swift."""
import base64
import json
import sys
from pathlib import Path

import numpy as np
import onnxruntime as ort
from tokenizers import Tokenizer

root = Path(sys.argv[1])
options = ort.SessionOptions()
options.intra_op_num_threads = 2
model = ort.InferenceSession(str(root / "model_quantized.onnx"), options, providers=["CPUExecutionProvider"])
tokenizer = Tokenizer.from_file(str(root / "tokenizer.json"))
tokenizer.enable_truncation(max_length=256)
tokenizer.enable_padding()

for line in sys.stdin:
    batch = tokenizer.encode_batch(json.loads(line))
    feeds = {key: np.array([getattr(item, field) for item in batch], dtype=np.int64)
             for key, field in (("input_ids", "ids"), ("attention_mask", "attention_mask"),
                                ("token_type_ids", "type_ids"))}
    vectors = model.run(None, feeds)[0][:, 0, :]
    print(json.dumps([base64.b64encode(v.tobytes()).decode() for v in vectors]), flush=True)
