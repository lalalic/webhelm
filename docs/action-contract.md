# Action metadata and input contracts

Platform developers own the Action definition in the separate Actions repository, under `platforms/<slug>/manifest.yaml`. See its [NEW_PLATFORM developer reference](https://github.com/lalalic/webhelm-actions/blob/main/platforms/NEW_PLATFORM.md).

## Discovery

```sh
webhelm platform profile PLATFORM
webhelm platform profile PLATFORM ACTION
webhelm platform run PLATFORM ACTION --help
webhelm help platform run PLATFORM ACTION
```

The profile returns JSON. Both help spellings read the selected Action's manifest without running the module or starting Chrome. Legacy manifests still work and may have no declared contract. The platform profile preserves its publishing fields/media and includes selected Action contracts.

## One source of truth

Each Action entry declares title, description, path, fields, tags, credits and optional media/notes. Existing publishing fields and media move to actions.post, with top-level YAML aliases for older Runtime versions. Metadata must match the selected implementation, including local overrides. Official preview metadata comes from the generated platforms/_catalog.json; it is not execution authority and does not override installed contracts.

The CLI and ordinary Runtime runner use the same field validation. Required values, string/list bounds, enums, integer ranges, opt-in strict booleans and image counts are enforced. Unknown keys and undeclared parameters remain compatible with legacy Actions and Queue policy metadata. Defaults are descriptive and not inserted by the validator. Nested objects, media format/size/duration, conditional requirements, exact target identity, publication authorization and receipts remain the responsibility of Action code. Do not claim schema-complete validation or verified site limits without evidence.

The Advance dialog renders title/description/fields using text content, including read-only Official previews. It offers the existing invocation copy and a separate help copy. Neither preview nor help executes code.

## Review and publish

Update manifests from the implementation and delegated helper contracts, regenerate the catalog with the Actions repository's `python3 platforms/_generate_catalog.py`, run its `--check`, and run Actions and Runtime tests. Verify both help forms and JSON profile before executing. Use owned browser sessions for read-only smoke tests. Never treat field metadata as authorization for publication, payments or generation.
