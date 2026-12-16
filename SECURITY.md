# Security Policy

## Reporting a Vulnerability

We take security seriously. If you discover a security vulnerability in Muskeg Hub, please report it responsibly.

Muskeg Hub is maintained by PoCo Technologies Canada Ltd. and the Muskeg Hub maintainers on a best-effort basis.

### How to Report

**Please do NOT report security vulnerabilities through public GitHub issues.**

Instead, report it privately through GitHub: open the repository's **Security** tab and choose **Report a vulnerability**, or go to https://github.com/tunwinlat/muskeg-hub/security/advisories/new.

If the vulnerability is in code Muskeg Hub inherits from its upstream project, [Craft Agents](https://github.com/craft-ai-agents/craft-agents-oss), report it to the upstream project as well, following [its security policy](https://github.com/craft-ai-agents/craft-agents-oss/blob/main/SECURITY.md).

Include the following information:
- Description of the vulnerability
- Steps to reproduce the issue
- Potential impact
- Any suggested fixes (optional)

### What to Expect

- **Acknowledgment**: We aim to acknowledge reports within 7 days.
- **Assessment and fix**: We prioritise critical issues. Fix times depend on maintainer availability, and on upstream when the issue is in upstream code.

### Scope

This policy applies to:
- The Muskeg Hub desktop app, headless server, Web UI and CLI built from this repository
- The `@craft-agent/*` packages as they exist in this repository

The upstream project's own app and services are out of scope here. Report issues in them to the upstream project.

### Out of Scope

- Third-party dependencies (report to their maintainers)
- Social engineering attacks
- Denial of service attacks

## Supported Versions

| Version | Supported          |
| ------- | ------------------ |
| Latest  | :white_check_mark: |
| < Latest | :x:               |

We only fix the latest `main`. This fork publishes no releases and has no auto-update, so pull and rebuild to get fixes.

## Security Best Practices

When using Muskeg Hub:

1. **Keep credentials secure**: Never commit `.env` files or credentials
2. **Use environment variables**: Store secrets in environment variables
3. **Review permissions**: Be cautious with "Execute" permission mode
4. **Update regularly**: Pull and rebuild to pick up fixes

## Acknowledgments

We appreciate responsible disclosure and will acknowledge security researchers who report valid vulnerabilities (with their permission).
