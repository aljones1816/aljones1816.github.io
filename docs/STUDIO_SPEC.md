# An Ongoing Survey — Private Writing Studio

Supplemental Creative Direction & Engineering Specification · Internal name: **Survey Studio**

> Written by Alan; saved here so every contributor works from the same document. It supplements
> `docs/SPEC.md`. Preserve the established public-facing visual identity and Living Terrain concept.
> The private writing studio is a new first-class component of the project.
> Decisions taken with Alan on top of this spec are recorded in `docs/STUDIO_DECISIONS.md`.

## 1. Product vision

Build a private, single-author writing and publishing application that Alan genuinely enjoys using. This is not merely a CMS administration panel. It should feel like a polished, independent writing platform with the care and attention to detail associated with premium writing applications. The experience should be calm, responsive, aesthetically coherent, reliable, and conducive to sustained creative thought.

Take inspiration from: iA Writer's distraction-free writing experience; Bear's typography and attention to detail; Ghost's editorial publishing workflow; Notion's flexible content blocks; Ulysses' organization and writing environment; the existing public website's scientific editorial and mid-century modernist design language.

Do not clone any of these applications. The goal is a bespoke writing environment that belongs to the same visual world as the public website.

## 2. Core principles

- Writing is the primary activity.
- Interface elements should recede while writing.
- Markdown is a first-class authoring format.
- Rich text and structured editorial layouts must also be supported.
- The author should never lose work.
- Drafts must remain private.
- Publishing must be intentional.
- Content must remain portable.
- The application should feel excellent even when used exclusively as a private notebook.
- Favor quality of interaction over quantity of features.

## 3. Visual design

Inherit the public website's design tokens: Limestone `#F1EFE6`; Deep Ink `#263D41`; Lichen `#84998B`; Oxide `#B74D34`; Fog `#D2D9CB`; Graphite Green `#46534F`; Muted Ink `#65786D`; Survey Rule `#A8ADA4`. Adjust contrast as necessary for accessibility.

Typography: **Newsreader** for document titles and default rich text writing. **Bricolage Grotesque** for application controls. **IBM Plex Mono** for metadata, dates, document status, and Markdown source.

Use: fine dividing rules; restrained color accents; generous editorial spacing; carefully aligned interface elements; minimal border radii; subtle interaction feedback; purposeful icons; consistent keyboard focus indicators.

Avoid: generic admin dashboard templates; SaaS-style card grids; excessive rounded surfaces; decorative gradients; heavy shadows; dense toolbars; permanent formatting ribbons; intrusive notifications; excessive animation.

The studio should feel like a quiet editorial office, not a corporate content management system.

## 4. Application layout

### 4.1 Navigation sidebar
Desktop width approximately 220–260px. Use a slightly darker neutral surface than the writing canvas. Include: small aj. / studio identity; New writing action; Overview; All writing; Drafts; Published; Scratchpad; Workbench; Projects; Media library; recently edited documents; Settings; link to public website. The sidebar must be collapsible. Avoid unnecessary nesting and complicated navigation.

### 4.2 Editor header
A restrained header containing: current document location; save status; Preview action; Publish or Update action; optional document settings action. The save status should communicate: Saving; Saved; Offline; Unsaved changes; Save failed. **Never indicate that a document is saved before persistence has been confirmed.**

### 4.3 Writing canvas
Center the writing surface in the available space. Default maximum prose width approximately 680–740px. Recommended default body typography: Newsreader; 19–21px; approximately 1.65–1.8 line height; comfortable paragraph spacing. Document titles should use expressive editorial typography at approximately 48–64px on desktop. The writing canvas should feel like a beautiful document, not a form containing a text area.

### 4.4 Optional document inspector
A collapsible right-side panel, approximately 280–320px wide, for: document outline; tags; slug; publication status; publication date; excerpt; featured image; SEO metadata; revision history; layout settings. Keep this panel closed by default during ordinary writing.

### 4.5 Editor footer
A quiet status bar may include: word count; estimated reading time; current editing mode; focus mode; document outline toggle; layout controls. Avoid displaying unnecessary statistics.

## 5. Studio overview

The studio landing page should feel personal and welcoming. Suggested composition: small date annotation; editorial greeting *Good morning, Alan.*; optional understated subtitle; Start writing action; recently edited drafts; recently published work; Scratchpad access; a subtle terrain-derived illustration. Greeting may adapt to time of day. Do not create a productivity dashboard. No analytics charts, engagement metrics, streaks, or publishing pressure.

## 6. Editing modes

Support three interchangeable authoring modes.

### 6.1 Rich text
Default visual writing mode. Requirements: inline formatted text; Markdown input shortcuts; keyboard shortcuts; contextual formatting toolbar; slash-command insertion menu; drag-and-drop content block rearrangement; paste handling; undo and redo; accessible editing behavior. Typing standard Markdown patterns should produce their corresponding formatted elements where appropriate. The editor should not feel like an HTML document builder.

### 6.2 Markdown source
A dedicated source editor with: syntax highlighting; monospaced typography; soft wrapping; Markdown keyboard shortcuts; optional line numbers; search; undo and redo; code fence support; frontmatter editing where appropriate. Use CodeMirror 6 or another mature editor foundation.

### 6.3 Split view
Display Markdown source alongside live rendered output. The preview must use the public website's actual typography, styles, and supported content components. Avoid maintaining a separate approximate preview renderer.

### 6.4 Document fidelity
Switching between editing modes must not silently discard content, metadata, formatting, or custom layout information. Investigate the appropriate canonical document representation before committing to an editor framework. Potential approaches: (1) Markdown-first storage with a documented extension syntax for structured blocks; (2) structured document storage with deterministic Markdown serialization and import. Prefer Markdown-first storage if it can faithfully represent all supported editorial components. Do not maintain independently editable Markdown and JSON versions without a clearly defined source of truth. Build round-trip serialization tests. If a document contains an unsupported element, preserve it or provide an explicit warning. Never silently remove it.

## 7. Editorial content blocks

Support ordinary Markdown elements: paragraphs; headings; bold and italic text; links; ordered and unordered lists; task lists; blockquotes; horizontal rules; tables; code fences; footnotes.

Support structured editorial components: standard image with caption; wide image; full-bleed figure; side-by-side image comparison; photo gallery; image and prose composition; pull quote; field note or editorial annotation; syntax-highlighted code with filename; mathematical notation; charts and data visualizations; embedded terrain study; internal project reference; internal article reference.

Use a curated component system rather than arbitrary page-builder styling. Each component should have: defined schema; editor representation; public renderer; responsive behavior; accessible semantics; serialization format; validation tests. Investigate Markdown directives or another documented, portable extension format for custom blocks. Do not allow arbitrary executable MDX or untrusted JavaScript from the writing interface.

## 8. Block insertion and layout controls

Typing `/` at the beginning of an empty block should open a searchable insertion menu providing: block name; short description; appropriate icon or small layout preview; keyboard navigation. Image and layout blocks should expose contextual controls. Potential layout options: normal reading width; wide; full bleed; two-column composition; image left / text right; image right / text left. All layouts must adapt intelligently to mobile. Do not allow unrestricted absolute positioning or arbitrary visual styling.

## 9. Focus mode

Treat focus mode as a core product feature. A keyboard shortcut and visible control should enter a distraction-free writing environment.

Hide: navigation sidebar; document inspector; most editor controls; publication actions; nonessential metadata. Preserve: document title; writing canvas; quiet save status; a discoverable exit action.

Optional settings: typewriter scrolling; active paragraph highlighting; active sentence highlighting; surrounding paragraph dimming; adjustable font size; adjustable line height; adjustable reading width; serif or monospace writing font; full-screen mode where supported. Preferences should persist across sessions. Focus mode must not interfere with normal editing, text selection, accessibility, or keyboard navigation.

## 10. Themes

Implement three coherent writing themes. **Limestone** (default): warm paper background, deep ink text, muted lichen accents. **Paper**: brighter, cleaner neutral writing environment. **Deep Ink**: dark theme using deep blue-green surfaces, warm cream typography, and subdued green accents. Themes should affect the private editor only unless explicitly configured otherwise. The public website's visual identity should remain independent.

## 11. Writing organization

Support: published articles; draft articles; private notes; scratchpad entries; workbench entries; project pages; static page content where appropriate.

Provide: search; tags; sort by recently edited; sort by created date; sort by publication date; archive; trash and restore; pinned documents; recently opened documents. Avoid building a complex organizational hierarchy before it is needed.

The Scratchpad should support quick private capture without requiring titles, slugs, categories, or publication metadata. A scratchpad entry can later be promoted into an article draft.

## 12. Autosave and reliability

**This is a non-negotiable requirement.** Implement: debounced server-side autosave; immediate local recovery persistence; save on document navigation where possible; visible persistence status; retry behavior; offline detection; recovery after browser refresh or crash; protection against stale writes from multiple tabs; explicit conflict handling. Use IndexedDB or another appropriate browser storage mechanism for local recovery. Do not rely solely on browser unload events to save content. Avoid generating a permanent revision for every keystroke. Maintain meaningful revision checkpoints.

Test: browser refresh during editing; network disconnection; failed API request; authentication expiry; multiple tabs editing the same document; reopening an unsaved document; browser crash recovery; large documents; image uploads interrupted by network failure.

**Never silently overwrite newer content with stale data.**

## 13. Revision history

Provide a document history interface. Each meaningful revision should record: document ID; revision ID; timestamp; content snapshot or recoverable delta; relevant metadata; revision reason where available. Allow: viewing an earlier revision; comparing revisions; restoring an earlier version; creating a new revision from restored content. Restoring a revision should not permanently destroy subsequent history. Define a sensible retention strategy that balances reliability and storage usage.

## 14. Media library

Build a simple, visually attractive media library. Support: drag-and-drop upload; clipboard image paste; mobile photo upload; image preview; alternative text; captions; credits; file metadata; image dimensions; search; usage references. Investigate browser-side image resizing and compression. Generate appropriate responsive image variants. Preserve originals where practical. Remove sensitive EXIF metadata, especially GPS coordinates, from public image derivatives. Draft media must not become publicly accessible merely because it was uploaded. Prevent accidental deletion of media referenced by published content. Use object storage rather than storing large binary assets in the document database.

## 15. Preview

Provide an accurate preview of the public article before publishing. Support: desktop preview; tablet preview; mobile preview; full-page preview; draft preview behind authentication. The preview should share the public site's actual rendering components. Preview must include: typography; editorial layouts; responsive images; code styling; custom components; article metadata; terrain embeds. Do not expose unpublished previews through guessable public URLs.

## 16. Publishing workflow

Maintain a strict distinction between working drafts and published revisions. Required behavior:

1. Author creates or edits a draft.
2. Draft autosaves privately.
3. Author previews the document.
4. Author opens publishing controls.
5. Required metadata is validated.
6. Author explicitly confirms publication.
7. An immutable published revision is created.
8. Public website receives the published revision.
9. Publication success or failure is accurately reported.

Editing a published document must create or update a working draft without changing the currently public version. Support: publish; update published article; unpublish; archive; restore; publication date; slug editing with appropriate redirects. Scheduled publishing may be implemented later. Public updates should be atomic where practical. A failed publishing operation must not leave the public website in a partially updated state.

## 17. Technical architecture

The existing Astro public website remains the foundation. Investigate a private studio application built with: React; TypeScript; Vite or an appropriate Astro integration; custom CSS; shared design tokens; shared public content rendering components.

Evaluate editor foundations: Milkdown; Tiptap; ProseMirror; CodeMirror 6. Milkdown is a preferred initial candidate because Markdown fidelity is important. Tiptap may be preferable if structured editorial components require greater flexibility. Prototype both if necessary. Do not build a contenteditable engine from scratch.

Choose the editor based on: Markdown fidelity; custom block support; serialization reliability; accessibility; keyboard behavior; mobile editing; extensibility; performance; licensing; dependency maintenance; quality of the resulting writing experience.

## 18. Hosting and infrastructure

Investigate Cloudflare's developer platform as the preferred hosting environment. Potential architecture: public Astro site on Cloudflare Workers with static assets, or Cloudflare Pages; private studio on a separate protected subdomain; Worker-based application API; D1 for document persistence and revision metadata; R2 for media and larger assets; Cloudflare Access for single-author authentication; GitHub for application source control and CI/CD.

Aim to operate within free-tier allowances. Verify current limits, pricing, authentication availability, and billing requirements before provisioning resources. **Do not automatically enable paid infrastructure without approval.** The architecture should remain portable enough to migrate if necessary.

Evaluate whether the public site should consume published snapshots at runtime or through a static publishing pipeline. Prefer static or aggressively cached public content. Avoid coupling public availability to the private studio.

## 19. Authentication and security

The studio is private and intended for one authorized user. Requirements: strong authentication through an established identity provider; explicit account allowlisting; no public registration; server-side authorization for every private API operation; authenticated media uploads; protected draft previews; secure session handling; appropriate CSRF protections; content sanitization; input validation; rate limiting where appropriate; secure secret storage; no credentials embedded in client code; no draft data included in public builds or repositories.

If using Cloudflare Access, validate the authentication token and expected audience and issuer at the backend. Prevent bypass through alternate deployment URLs, direct Worker endpoints, or unprotected preview environments. Robots directives and hidden navigation links are not security controls. Avoid implementing a custom password authentication system unless genuinely necessary.

## 20. Data model

Design a schema supporting: documents; working drafts; published revisions; revision history; tags; media assets; document-to-media references; user preferences; publication events; redirects. Keep the schema simple and appropriate for a single-author application. Use explicit schema migrations. Avoid introducing multi-tenant architecture, organizational permissions, or collaborative editing infrastructure.

## 21. Portability and backups

The author must retain ownership and control of all writing. Provide: individual document Markdown export; complete Markdown archive export; metadata export; media export; import from Markdown files; documented structured-block syntax; reproducible backup and restore procedures. A complete export should allow migration away from the studio without manually reconstructing articles. Investigate optional automated backups to a private Git repository or another suitable private storage destination. **Never export private drafts into a public repository.** Use an independent backup strategy rather than relying solely on database-provider recovery features.

## 22. Mobile and tablet experience

The studio must be usable on desktop, laptop, iPad and iPhone. Desktop is the primary long-form writing environment. Mobile should be excellent for: capturing thoughts; editing drafts; reviewing writing; uploading photographs; previewing and publishing articles. Account for: on-screen keyboard behavior; selection and cursor handling; touch-friendly contextual controls; safe-area insets; Mobile Safari; interrupted network connectivity; responsive sidebar and inspector behavior. Consider progressive web app installation after the core experience is stable.

## 23. Accessibility and performance

Target WCAG 2.2 AA where applicable. Requirements: keyboard-accessible editing controls; accessible command menus; visible focus indicators; screen-reader-compatible navigation; sufficient contrast; reduced-motion support; reliable text selection; predictable keyboard shortcuts; no unnecessary input latency. Typing should feel immediate even in long documents. Do not perform expensive serialization or rendering synchronously on every keystroke. Measure editor responsiveness with representative long articles and complex content blocks.

## 24. Explicitly excluded from the initial scope

Multi-user collaboration; public registration; comments; newsletter marketing automation; monetization; engagement dashboards; AI writing assistants; social media integrations; arbitrary website page building; complex role-based access control; gamified writing goals.

## 25. Implementation phases

- **Phase A — Editor investigation.** Prototype candidate editing frameworks. Test: Markdown round trips; custom block insertion; undo and redo; long-document performance; mobile editing; serialization fidelity. Document tradeoffs before selecting the foundation.
- **Phase B — Visual foundation.** Implement: studio layout; shared design tokens; overview; navigation; editor canvas; contextual controls; focus mode; writing themes. Review actual rendered screenshots. The studio should already feel beautiful before backend integration.
- **Phase C — Persistence.** Implement: document storage; autosave; local recovery; revision history; search; draft organization. Prioritize reliability over advanced features.
- **Phase D — Editorial components.** Implement the curated block system. Share rendering components with the public website. Validate Markdown serialization and responsive behavior.
- **Phase E — Media and publishing.** Implement: media library; secure uploads; draft preview; publishing workflow; published revision separation; public website integration.
- **Phase F — Security and deployment.** Implement authentication and authorization. Validate draft privacy, deployment isolation, backup procedures, and infrastructure costs.
- **Phase G — Product refinement.** Review the studio as a writing product rather than an administrative interface. Spend meaningful time writing actual sample articles using the application. Identify and correct: distracting interface elements; awkward keyboard interactions; cursor jumps; uncomfortable typography; excessive clicks; unreliable saving; layout inconsistencies; mobile editing problems. Do not consider the project complete merely because the CRUD operations work.

## 26. Agent coordination

The primary coordinating agent owns: overall product architecture; visual consistency; editor framework selection; acceptance criteria; test strategy; integration; security review; final experience review. Delegate focused workstreams to implementation agents. Use independent verification agents to assess: Markdown fidelity; data integrity; autosave reliability; authentication and authorization; publishing isolation; visual quality; accessibility; mobile behavior; performance. The coordinating agent must inspect rendered interfaces and actual editing interactions. Do not rely solely on automated tests or implementation-agent reports.

Treat this specification as a detailed statement of intent, not an inflexible implementation recipe. Investigate, prototype, learn, and adapt where appropriate. Preserve the established creative direction.

## 27. Acceptance criteria

The studio is successful when:

- It visually belongs to the same world as the public website.
- Writing feels immediate, comfortable, and distraction-free.
- Markdown and rich text modes preserve document fidelity.
- Structured editorial layouts are easy to compose.
- Focus mode is genuinely pleasant.
- Drafts survive ordinary failures and interruptions.
- Published content remains stable while drafts are edited.
- Private content cannot be accessed publicly.
- Preview accurately reflects the public website.
- Images and custom components work across screen sizes.
- Content can be exported independently of the application.
- Infrastructure remains inexpensive and maintainable.
- **Alan would choose to write here even if he had no intention of publishing.**

The final criterion is especially important. This should not feel like a tool Alan is required to use to maintain his website. It should feel like a place he wants to return to.
