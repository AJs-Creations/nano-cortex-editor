# /// script
# requires-python = ">=3.10"
# dependencies = ["jsonschema==4.25.1", "referencing"]
# ///
"""Development check: do the schemas in format/ mean the same to a standard JSON Schema validator as to the editors?

    uv run scripts/check-format-schemas.py

Every case in format/tests/cases.json that is a readable preset or backup must be valid for jsonschema (draft 2020-12)
exactly when it has no format.version and no schema.* error: the editors refuse a version before they look at the schema,
and the schema has to refuse the same ones. Nothing in the app or in CI needs this.
"""
import json
import sys
from pathlib import Path

from jsonschema import Draft202012Validator
from referencing import Registry, Resource

root = Path(__file__).resolve().parent.parent / "format"
schemas = {name: json.loads((root / f"{name}.schema.json").read_text("utf-8")) for name in ("preset", "backup")}
registry = Registry().with_resources((f"{name}.schema.json", Resource.from_contents(s)) for name, s in schemas.items())
for schema in schemas.values():
    Draft202012Validator.check_schema(schema)

compared, wrong = 0, []
for case in json.loads((root / "tests/cases.json").read_text("utf-8")):
    codes = {e["code"] for e in case["errors"]}
    if any(c.startswith("file.") or c == "format.unknown" for c in codes):
        continue
    data = json.loads((root / "tests" / case["file"]).read_text("utf-8-sig"))
    schema = schemas[data["format"].removeprefix("nano-")]
    errors = [e.message for e in Draft202012Validator(schema, registry=registry).iter_errors(data)]
    compared += 1
    if bool(errors) != any(c == "format.version" or c.startswith("schema.") for c in codes):
        wrong.append((case["file"], sorted(codes), errors[:3]))

for w in wrong:
    print("DIFFERS", *w)
print(f"{compared} files compared, {len(wrong)} differ")
sys.exit(1 if wrong else 0)
