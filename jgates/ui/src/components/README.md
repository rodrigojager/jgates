# The interface's building blocks

Every screen is built from the same pieces, so a person who has learned one screen can read all of them. A screen
composes these pieces; it does not draw its own version of them. Texts always come from a catalog (`t()`), in every
language the interface supports (today Brazilian Portuguese and English); a new language is a new
`messages.<locale>.json` next to each existing one.

## Rules

1. **One primary action per view.** The action that follows the happy path is the only `btn primary`. It sits in the
   page header (`PageHeader` `actions`) or at the right of the `ActionBar`, always in the same place.
2. **Every action has an icon.** A button with text has its icon before the text. An action shown only as an icon is an
   `IconButton`: its label is its tooltip and its accessible name. Use icons alone for rare or repeated actions (a row's
   baseline, export, open folder), never for the primary action.
3. **What needs the person first.** What the person must do or decide comes first on the screen (the next step, the
   verdict, the search); what only informs comes after; what is rarely needed is folded one click away (`Fold`) on the
   same screen, never moved to another screen.
4. **Group by what the person is doing.** The menu has three groups (Validate, Review with AI, Project); a task that
   spans screens shows its steps (`FlowSteps`) instead of listing them in the menu. A screen shows the options of its
   context, not every option of the product.
5. **Mascots tell what happens.** A running validation or review shows its six mascots big and animated (3D). A settled
   result shows them as cards tinted by the outcome (`QualityMascotStrip variant="cards"`, `PhaseCards`); configuration
   screens show the compact row (`variant="compact"`); a card that only summarises shows miniatures (`variant="mini"`,
   `SemanticMinis`). A verdict never sits beside a single mascot: one mascot would say that only its category matters.
6. **Status is never colour alone.** Every state has an icon and a word: a check and "Approved", a warning and
   "Problems found", an hourglass and "Waiting".

## Pieces

| Piece | File | Use it for |
| --- | --- | --- |
| `PageHeader` | `page.tsx` | The top of every screen: icon, a title that says what the screen is, one sentence of purpose, the screen's actions. |
| `FlowSteps` | `page.tsx`, `flows.ts` | The steps of a task across screens: `qualitySteps()`, `semanticSteps()`, `journeySteps()`. |
| `Stepper` | `Stepper.tsx` | The steps inside one screen (same look as `FlowSteps`). |
| `ActionBar` | `page.tsx` | The end of a step: secondary actions left, the one that moves on right. |
| `IconButton` | `page.tsx` | An action as an icon with a tooltip and an accessible name. |
| `Fold` | `page.tsx` | Something useful but rarely needed, opened in place. |
| `HubGrid`, `HubCard` | `page.tsx` | Destinations or choices as cards with an icon, a name and one sentence. |
| `QualityMascotStrip` | `QualityMascotStrip.tsx` | The six Quality mascots: `full`, `compact`, `cards` (with `counts`), `mini`. One WebGL context for the whole app. |
| `MascotEcho` | `QualityMascotStrip.tsx` | The mascot of a category in miniature beside a row of a list (`<MascotEcho domain="security" />`). The strip of the screen draws it when it has `echoes`: a copy of each frame of its own gallery, so it is the animated model, with no second WebGL context and no still picture. |
| `PhaseCards`, `SemanticMinis` | `screens/semantic-run/SemanticMascotStrip.tsx` | The six AI mascots of a settled review, and their miniatures. |
| `DoctorAvatar` | `DoctorAvatar.tsx` | The doctor (environment) in 3D where the environment is the subject; the menu card uses its still picture. |

The look of each piece lives in its own CSS file (`page.css`, `stepper.css`, `quality-mascots.css`,
`mascot-strip.css`) and uses only the theme's tokens (`theme/theme.css`), so the light and dark themes come for free.
