# Security Policy

## Reporting a vulnerability

Please do not report security vulnerabilities through public GitHub issues.

Report suspected vulnerabilities to the Databricks security team at
**security@databricks.com**. Include a description of the issue, the affected version, and
steps to reproduce where possible. You will receive an acknowledgement, and the team will
coordinate a fix and disclosure timeline with you.

## Scope

This package is build tooling and an SCM substrate. It mints short-lived database
credentials and runs the Databricks and git CLIs on the caller's behalf; it stores no
long-lived secrets itself. Report any case where it leaks a credential, token, or
connection string into logs, output, or committed files.
