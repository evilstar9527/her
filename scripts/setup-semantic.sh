#!/bin/sh
# Optional local Chinese sentence encoder. No private data needed for setup.
set -eu
root="${HER_HOME:-$HOME/.her}/semantic"
mkdir -p "$root"
cd "$root"
python3 -m venv env
env/bin/python -m pip install 'onnxruntime==1.32.0' 'tokenizers==0.22.2'
fetch() {
  name=${1##*/}
  curl -fsSL --retry 2 "https://huggingface.co/Xenova/bge-small-zh-v1.5/resolve/main/$1" -o "$name.partial"
  printf '%s  %s\n' "$2" "$name.partial" | shasum -a 256 -c -
  mv "$name.partial" "$name"
}
fetch tokenizer.json 48cea5d44424912a6fd1ea647bf4fe50b55ab8b1e5879c3275f80e339e8fae26
fetch onnx/model_quantized.onnx 15b717c382bcb518ba457b93ea6850ede7f4f1cd8937454aa06972366cd19bcc
