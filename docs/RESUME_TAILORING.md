# Résumé tailoring toolkit

This kit collects the résumé-writing and application-review tools already built for Mosaic. Start with an exact employer posting and a verified master career history. Use the portfolio guide to select the strongest project for that opening, then review the tailored copy and final PDF before sharing them.

## Toolkit resources

| Resource | Use it for |
| --- | --- |
| [Mosaic `/tailor` skill](../.claude/skills/tailor/SKILL.md) | Generate a résumé and optional cover letter for a queued job. |
| [Career import guide](CAREER_IMPORT.md) | Build a master career history, preserve title and date precision, and trace each claim to its source. |
| [Application quality guide](APPLICATION_QUALITY.md) | Compare a posting’s requirements with verified evidence and case studies, and prepare a private review packet. |
| [Portfolio application guide](PORTFOLIO_APPLICATION_GUIDE.md) | Choose a case study and adapt existing application and interview language. |
| [RoleMosaic setup and CLI reference](../rebuild/README.md) | Look up the rebuild’s setup, private workspace, and command syntax. |
| [Tailoring code](../src/documents/tailor.ts), [rendering code](../src/documents/render.ts), and [PDF templates](../src/documents/templates/default/) | Inspect how the legacy writer drafts, checks, and renders documents. |
| [Career import](../rebuild/src/career.js), [requirements review](../rebuild/src/quality.js), and [packet preparation](../rebuild/src/packets.js) | Inspect how the rebuild handles evidence, role requirements, and application packets. |

## Use the tools in order

1. **Build your fact base.** Use the career import guide to record roles, dates, contributions, and outcomes from your own materials. Keep applicant records in your private workspace.
2. **Check fit against the actual posting.** Read the complete posting. Record which requirements your evidence supports and which remain unknown. Use the portfolio guide to select one project that demonstrates how you did the work.
3. **Draft for the role.** In the full legacy Mosaic checkout, run `npx jev tailor JOB_ID --cover` for a job already in the queue. Omit `--cover` for a résumé only. The writer returns Markdown and PDF output under `documents/tailored/`. It uses the configured model service and sends the candidate context and posting to that service.
4. **Review the documents.** Read the copy and open the PDFs. Check titles, dates, links, metrics, and personal attribution. The writer checks for unsupported names, numbers, and skills using heuristics. Verify what each sentence claims against the original sources.
5. **Prepare the evidence packet if needed.** In the full RoleMosaic rebuild checkout, `review-role` records a completed requirement review, `register-resume` records the track PDF, and `prepare-packets` produces the local evidence packet. Follow the [quality guide](APPLICATION_QUALITY.md) for the exact arguments and approval steps.

## Download the toolkit

[Download the toolkit ZIP from GitHub Releases](https://github.com/howdycarter/role-mosaic/releases/tag/resume-tailoring-toolkit-2026-12-03). It contains documentation, templates, and selected source files. Run the commands from the full Mosaic checkout, which supplies the dependencies and application state. The two workflows share the goal of evidence-led tailoring. The legacy CLI writes drafts, and the rebuild assembles and validates evidence packets from reviewed materials.

`jev` is the legacy CLI command. That codebase also configures TypeSafe Jev through OpenRouter for decision and ranking calls, and the tailored-document writer uses its Claude configuration. The separate Treg pilot used Hirebase for job discovery and optional employer research.

Mosaic’s `/resume` command resumes interrupted application forms. Use `/tailor` for résumé writing. The Mosaic source copies retain their [MIT license](../LICENSE).
