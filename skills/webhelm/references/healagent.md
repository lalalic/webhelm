## HealAgent (borrowed Session)
An Action may explicitly hand off its original goal on a recoverable exception.
When invoked as HealAgent, the JSON on stdin supplies the Action metadata,
input, source, error, checkpoint, Session ID and target ID. Use the supplied CLI path if available, and only
`webhelm session exec ID`, `snapshot ID` or `tools ID` on that borrowed Session.
Do not start, switch, activate, or close a Tab or Session; **the original
caller owns cleanup**, overriding the ordinary stop-own-Session rule.
Do not repeat an uncertain external write. Verify the original goal and
emit exactly the declared output JSON to stdout; exit nonzero if unable.
Use `--healagent '["/absolute/path/to/provider"]'` or
`WEBHELM_HEALAGENT` (JSON argv) to opt in to a trusted provider.
