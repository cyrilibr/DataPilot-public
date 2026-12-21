"""Extract every JSON response example from the authoritative contract, contracts/openapi.yaml.

CI input for frontend/src/api/contract-parity.test.ts, which runs the frontend's production parsers over this output, so
the frontend never keeps a hand-copied contract. Reads the contract with yaml.safe_load, the backend's own reader
(backend/main.py serves the same parse as /openapi.json). Writes only OUT, which must not exist yet.

    python3 tools/contract_examples.py OUT.json

Keys are "METHOD path status name": name is the `examples` entry name, or "example" for a single `example`. Fails
closed on anything a JSON client would not receive verbatim: YAML dates/timestamps, non-string keys, NaN, non-local
references, or an example under a non-JSON media type.
"""
import hashlib
import json
import sys
from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parents[1]
CONTRACT = ROOT / "contracts/openapi.yaml"
METHODS = ("get", "put", "post", "delete", "patch", "options", "head", "trace")


class ContractError(ValueError):
    pass


def resolve(contract, node):
    while isinstance(node, dict) and "$ref" in node:
        ref = node["$ref"]
        if not isinstance(ref, str) or not ref.startswith("#/"):
            raise ContractError(f"non-local reference {ref!r}")
        node = contract
        for part in ref[2:].split("/"):
            node = node[part.replace("~1", "/").replace("~0", "~")]
    return node


def plain(value, where):
    """Reject values that json.dumps would silently convert (int keys) or that YAML typed (dates)."""
    if isinstance(value, dict):
        for key, item in value.items():
            if not isinstance(key, str):
                raise ContractError(f"{where}: non-string key {key!r}")
            plain(item, f"{where}.{key}")
    elif isinstance(value, list):
        for index, item in enumerate(value):
            plain(item, f"{where}[{index}]")
    elif not (value is None or isinstance(value, (str, bool, int, float))):
        raise ContractError(f"{where}: {type(value).__name__} is not JSON")


def examples(contract):
    out = {}
    for path, item in contract["paths"].items():
        for method in METHODS:
            if method not in item:
                continue
            for status, response in item[method]["responses"].items():
                response = resolve(contract, response)
                for media, content in (response.get("content") or {}).items():
                    found = {"example": content["example"]} if "example" in content else {}
                    found.update({name: resolve(contract, ex)["value"] for name, ex in content.get("examples", {}).items()})
                    if found and media != "application/json":
                        raise ContractError(f"{method.upper()} {path} {status}: example under {media}")
                    for name, value in found.items():
                        key = f"{method.upper()} {path} {status} {name}"
                        plain(value, key)
                        if key in out:
                            raise ContractError(f"duplicate key {key}")
                        out[key] = value
    return out


def main(argv):
    if len(argv) != 2:
        print("usage: contract_examples.py OUT.json", file=sys.stderr)
        return 64
    raw = CONTRACT.read_bytes()
    document = {"contract": "contracts/openapi.yaml", "contract_sha256": hashlib.sha256(raw).hexdigest(),
                "examples": examples(yaml.safe_load(raw))}
    with open(argv[1], "x", encoding="utf-8") as stream:  # "x": never overwrite
        json.dump(document, stream, allow_nan=False, ensure_ascii=False, indent=1, sort_keys=True)
    print(f"{len(document['examples'])} examples from contracts/openapi.yaml {document['contract_sha256']}")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
