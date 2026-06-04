#!/usr/bin/env bash
# Generate protobuf-ts message types from the canonical idl/*.proto into cf/src/pb/.
# Both the Worker and the existing www/ frontend consume protobuf-ts (2.9.3), so the
# wire (de)serialization is byte-identical. This generates ALL messages including
# rpc_master (ServerMessage/ClientMessage) which www/lib/pb lacks.
#
# Requires: protoc + @protobuf-ts/plugin (installed as a dev dep). Run from cf/.
set -euo pipefail

IDL_DIR="$(cd "$(dirname "$0")/../../idl" && pwd)"
OUT_DIR="$(cd "$(dirname "$0")/.." && pwd)/src/pb"
mkdir -p "$OUT_DIR"

# protoc-gen-ts is provided by @protobuf-ts/plugin (node_modules/.bin).
PROTOC="${PROTOC:-protoc}"
export PATH="$(cd "$(dirname "$0")/.." && pwd)/node_modules/.bin:$PATH"

"$PROTOC" \
  --ts_out "$OUT_DIR" \
  --ts_opt long_type_string \
  --ts_opt client_none \
  --ts_opt server_none \
  -I "$IDL_DIR" \
  "$IDL_DIR"/common.proto \
  "$IDL_DIR"/api_*.proto \
  "$IDL_DIR"/types_*.proto \
  "$IDL_DIR"/rpc_master.proto

echo "generated protobuf-ts types into $OUT_DIR"
echo "next: wire src/codec.ts + src/do/frames.ts to use the generated MessageType.{toBinary,fromBinary,toJson,fromJson}"
