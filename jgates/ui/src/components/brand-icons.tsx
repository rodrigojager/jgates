import { useId, type ReactNode } from "react";
import { Icon } from "./icons";
import "./brand-icons.css";

// The small mark beside the name of an AI service (a provider card, a review's provider line), the way chat apps show
// the service they talk to. Each mark is the vendor's own drawing, unaltered apart from its frame (the view box), in the
// colours the vendor ships for light and for dark backgrounds (brand-icons.css); the source of each is in
// THIRD_PARTY_NOTICES.md. The marks only say which service the person chose to run: no affiliation is implied. A
// connection that names no known service (openai-compatible, a named connection) gets the neutral link icon of the set.
// Always decorative: the service's name is written next to it.

type Brand = "openai" | "openrouter" | "claude" | "antigravity" | "opencode";

/** One mark: its frame and its drawing; `id` makes the ids of a mark's mask and filters unique on the page. */
const MARKS: Record<Brand, { viewBox: string; draw: (id: string) => ReactNode }> = {
  // OpenAI Blossom, OAI_OpenAI-Blossom_Black.svg / _White.svg of https://cdn.openai.com/brand/openai-logos.zip; the
  // path is unchanged, the view box keeps a margin around it instead of the file's wide frame.
  openai: {
    viewBox: "164 164 388 388",
    draw: () => <path d="M508.749 317.399C516.777 287.314 508.991 253.884 485.389 230.282C461.788 206.681 428.36 198.895 398.273 206.923C376.231 184.928 343.39 174.956 311.148 183.596C278.906 192.234 255.45 217.292 247.36 247.361C217.291 255.451 192.233 278.91 183.595 311.149C174.957 343.391 184.927 376.232 206.924 398.274C198.896 428.359 206.683 461.789 230.284 485.391C253.885 508.992 287.313 516.779 317.401 508.75C339.442 530.745 372.286 540.717 404.525 532.079C436.767 523.441 460.223 498.384 468.313 468.315C498.383 460.224 523.44 436.766 532.078 404.526C540.716 372.285 530.747 339.443 508.749 317.402V317.399ZM470.899 244.776C486.892 260.77 493.488 282.601 490.687 303.412L415.577 260.046C412.411 258.218 408.509 258.218 405.345 260.046L317.401 310.82V277.526C317.401 275.191 318.652 273.005 320.676 271.837L387.644 233.174C414.178 218.353 448.346 222.223 470.901 244.776H470.899ZM357.837 311.144L398.275 334.491V381.185L357.837 404.532L317.398 381.185V334.491L357.837 311.144ZM264.776 269.693C265.207 239.305 285.644 211.649 316.453 203.393C338.3 197.54 360.505 202.744 377.127 215.573L302.014 258.937C298.848 260.764 296.898 264.144 296.898 267.798V369.346L268.065 352.699C266.043 351.531 264.776 349.353 264.776 347.017V269.691V269.693ZM203.391 316.454C209.244 294.608 224.854 277.978 244.276 269.999V356.73C244.276 360.384 246.226 363.763 249.392 365.591L337.337 416.365L308.503 433.013C306.481 434.181 303.961 434.188 301.939 433.02L234.971 394.357C208.868 378.789 195.138 347.261 203.391 316.454ZM244.775 470.9C228.781 454.906 222.186 433.075 224.986 412.264L300.096 455.63C303.263 457.457 307.164 457.457 310.328 455.63L398.273 404.856V438.149C398.273 440.485 397.022 442.671 394.997 443.839L328.029 482.502C301.495 497.322 267.327 493.452 244.772 470.9H244.775ZM450.897 445.982C450.466 476.371 430.029 504.027 399.22 512.283C377.373 518.136 355.168 512.932 338.547 500.102L413.659 456.738C416.826 454.911 418.775 451.532 418.775 447.877V346.329L447.609 362.977C449.631 364.145 450.897 366.323 450.897 368.659V445.985V445.982ZM512.282 399.221C506.429 421.068 490.819 437.697 471.397 445.676V358.946C471.397 355.292 469.448 351.912 466.281 350.085L378.336 299.311L407.17 282.663C409.192 281.495 411.712 281.487 413.734 282.655L480.702 321.318C506.805 336.887 520.536 368.415 512.282 399.221Z" />,
  },
  // OpenRouter glyph, glyph-ink.svg / glyph-cloud.svg of https://openrouter.ai/brand/logos/transparent/glyph/svg/; the
  // path is unchanged, the view box is squared around the wide glyph.
  openrouter: {
    viewBox: "0 -147 1024 1024",
    draw: () => <path d="M795.893 0C915.776 0 1012.95 97.9963 1012.95 218.88C1012.95 339.764 915.776 437.76 795.893 437.76L1011.2 654.869C1038.55 682.447 1019.18 729.6 980.504 729.6H361.77C161.97 729.6 0 566.273 0 364.8C0 163.327 161.97 0 361.77 0L795.893 0ZM361.77 145.92C241.89 145.92 144.708 243.916 144.708 364.8C144.708 485.684 241.89 583.68 361.77 583.68C481.649 583.68 578.831 485.684 578.831 364.8C578.831 243.916 481.649 145.92 361.77 145.92Z" />,
  },
  // The Claude spark, icons/claude.svg of Simple Icons 16.40.0 (https://simpleicons.org/?q=claude, sourced from
  // https://claude.ai), in its brand colour #D97757; the path and the view box are unchanged. Claude Code and the
  // Claude API (Anthropic's API, sold under the Claude name) both show it.
  claude: {
    viewBox: "0 0 24 24",
    draw: () => <path d="m4.7144 15.9555 4.7174-2.6471.079-.2307-.079-.1275h-.2307l-.7893-.0486-2.6956-.0729-2.3375-.0971-2.2646-.1214-.5707-.1215-.5343-.7042.0546-.3522.4797-.3218.686.0608 1.5179.1032 2.2767.1578 1.6514.0972 2.4468.255h.3886l.0546-.1579-.1336-.0971-.1032-.0972L6.973 9.8356l-2.55-1.6879-1.3356-.9714-.7225-.4918-.3643-.4614-.1578-1.0078.6557-.7225.8803.0607.2246.0607.8925.686 1.9064 1.4754 2.4893 1.8336.3643.3035.1457-.1032.0182-.0728-.164-.2733-1.3539-2.4467-1.445-2.4893-.6435-1.032-.17-.6194c-.0607-.255-.1032-.4674-.1032-.7285L6.287.1335 6.6997 0l.9957.1336.419.3642.6192 1.4147 1.0018 2.2282 1.5543 3.0296.4553.8985.2429.8318.091.255h.1579v-.1457l.1275-1.706.2368-2.0947.2307-2.6957.0789-.7589.3764-.9107.7468-.4918.5828.2793.4797.686-.0668.4433-.2853 1.8517-.5586 2.9021-.3643 1.9429h.2125l.2429-.2429.9835-1.3053 1.6514-2.0643.7286-.8196.85-.9046.5464-.4311h1.0321l.759 1.1293-.34 1.1657-1.0625 1.3478-.8804 1.1414-1.2628 1.7-.7893 1.36.0729.1093.1882-.0183 2.8535-.607 1.5421-.2794 1.8396-.3157.8318.3886.091.3946-.3278.8075-1.967.4857-2.3072.4614-3.4364.8136-.0425.0304.0486.0607 1.5482.1457.6618.0364h1.621l3.0175.2247.7892.522.4736.6376-.079.4857-1.2142.6193-1.6393-.3886-3.825-.9107-1.3113-.3279h-.1822v.1093l1.0929 1.0686 2.0035 1.8092 2.5075 2.3314.1275.5768-.3218.4554-.34-.0486-2.2039-1.6575-.85-.7468-1.9246-1.621h-.1275v.17l.4432.6496 2.3436 3.5214.1214 1.0807-.17.3521-.6071.2125-.6679-.1214-1.3721-1.9246L14.38 17.959l-1.1414-1.9428-.1397.079-.674 7.2552-.3156.3703-.7286.2793-.6071-.4614-.3218-.7468.3218-1.4753.3886-1.9246.3157-1.53.2853-1.9004.17-.6314-.0121-.0425-.1397.0182-1.4328 1.9672-2.1796 2.9446-1.7243 1.8456-.4128.164-.7164-.3704.0667-.6618.4008-.5889 2.386-3.0357 1.4389-1.882.929-1.0868-.0062-.1579h-.0546l-6.3385 4.1164-1.1293.1457-.4857-.4554.0608-.7467.2307-.2429 1.9064-1.3114Z" />,
  },
  // Google Antigravity, the mark of https://antigravity.google/favicon.svg: the arch and its colour field, unchanged,
  // without the favicon's round backdrop; the view box is squared around the arch.
  antigravity: {
    viewBox: "22 22 92 92",
    draw: (id) => (
      <>
        <g transform="translate(12 10)">
          <path d="M89.6992 93.695C94.3659 97.195 101.366 94.8617 94.9492 88.445C75.6992 69.7783 79.7825 18.445 55.8659 18.445C31.9492 18.445 36.0325 69.7783 16.7825 88.445C9.78251 95.445 17.3658 97.195 22.0325 93.695C40.1159 81.445 38.9492 59.8617 55.8659 59.8617C72.7825 59.8617 71.6159 81.445 89.6992 93.695Z" fill="#3186FF"/>
          <mask id={`${id}-ag_fav_m`} style={{ maskType: "alpha" }} maskUnits="userSpaceOnUse" x="13" y="18" width="85" height="78">
            <path d="M89.6992 93.695C94.3659 97.195 101.366 94.8617 94.9492 88.445C75.6992 69.7783 79.7825 18.445 55.8659 18.445C31.9492 18.445 36.0325 69.7783 16.7825 88.445C9.78251 95.445 17.3658 97.195 22.0325 93.695C40.1159 81.445 38.9492 59.8617 55.8659 59.8617C72.7825 59.8617 71.6159 81.445 89.6992 93.695Z" fill="black"/>
          </mask>
          <g mask={`url(#${id}-ag_fav_m)`}>
            <g filter={`url(#${id}-ag_fav_f0)`}><ellipse cx="22.7873" cy="26.8098" rx="22.7873" ry="26.8098" transform="matrix(-0.112784 0.99362 -0.99362 -0.112781 66.2473 -15.5344)" fill="#FFE432"/></g>
            <g filter={`url(#${id}-ag_fav_f1)`}><ellipse cx="96.491" cy="35.1231" rx="29.5007" ry="30.1492" transform="rotate(76.9243 96.491 35.1231)" fill="#FC413D"/></g>
            <g filter={`url(#${id}-ag_fav_f2)`}><ellipse cx="9.02988" cy="41.6647" rx="30.832" ry="39.9417" transform="rotate(74.1257 9.02988 41.6647)" fill="#00B95C"/></g>
            <g filter={`url(#${id}-ag_fav_f3)`}><ellipse cx="11.2212" cy="42.8915" rx="30.22" ry="33.2695" transform="rotate(45.6065 11.2212 42.8915)" fill="#00B95C"/></g>
            <g filter={`url(#${id}-ag_fav_f4)`}><ellipse cx="75.7546" cy="104.822" rx="29.0177" ry="27.943" transform="rotate(76.9243 75.7546 104.822)" fill="#3186FF"/></g>
            <g filter={`url(#${id}-ag_fav_f5)`}><ellipse cx="33.5661" cy="35.4043" rx="33.5661" ry="35.4043" transform="matrix(-0.409539 0.912293 -0.912294 -0.409537 101.25 -15.1674)" fill="#FBBC04"/></g>
            <g filter={`url(#${id}-ag_fav_f6)`}><path d="M2.56802 149.695C-15.8116 142.48 15.5987 83.1163 23.4093 63.2203C31.22 43.3244 52.4514 33.0447 70.831 40.26C89.2107 47.4753 110.996 87.2162 103.185 107.112C95.3742 127.008 20.9477 156.91 2.56802 149.695Z" fill="#3186FF"/></g>
            <g filter={`url(#${id}-ag_fav_f7)`}><path d="M113.934 75.8079C109.013 81.5509 96.1724 78.6224 85.253 69.2667C74.3335 59.911 69.4704 47.6711 74.391 41.928C79.3116 36.185 92.1525 39.1136 103.072 48.4692C113.991 57.8249 118.855 70.0648 113.934 75.8079Z" fill="#749BFF"/></g>
            <g filter={`url(#${id}-ag_fav_f8)`}><ellipse cx="92.611" cy="23.7962" rx="44.2411" ry="27.5016" transform="rotate(34.0763 92.611 23.7962)" fill="#FC413D"/></g>
            <g filter={`url(#${id}-ag_fav_f9)`}><ellipse cx="23.4949" cy="29.5887" rx="23.7071" ry="13.7869" transform="rotate(112.516 23.4949 29.5887)" fill="#FFEE48"/></g>
          </g>
        </g>
        <defs>
          <filter id={`${id}-ag_fav_f0`} x="2.49348" y="-26.5423" width="69.0899" height="61.2525" filterUnits="userSpaceOnUse" colorInterpolationFilters="sRGB"><feGaussianBlur stdDeviation="3.89034"/></filter>
          <filter id={`${id}-ag_fav_f1`} x="28.7524" y="-32.0333" width="135.477" height="134.313" filterUnits="userSpaceOnUse" colorInterpolationFilters="sRGB"><feGaussianBlur stdDeviation="18.8078"/></filter>
          <filter id={`${id}-ag_fav_f2`} x="-62.2884" y="-21.9253" width="142.637" height="127.18" filterUnits="userSpaceOnUse" colorInterpolationFilters="sRGB"><feGaussianBlur stdDeviation="15.9884"/></filter>
          <filter id={`${id}-ag_fav_f3`} x="-52.5697" y="-20.8346" width="127.582" height="127.452" filterUnits="userSpaceOnUse" colorInterpolationFilters="sRGB"><feGaussianBlur stdDeviation="15.9884"/></filter>
          <filter id={`${id}-ag_fav_f4`} x="17.3619" y="45.4646" width="116.786" height="118.715" filterUnits="userSpaceOnUse" colorInterpolationFilters="sRGB"><feGaussianBlur stdDeviation="15.1937"/></filter>
          <filter id={`${id}-ag_fav_f5`} x="-7.44765" y="-60.4737" width="125.303" height="122.858" filterUnits="userSpaceOnUse" colorInterpolationFilters="sRGB"><feGaussianBlur stdDeviation="13.7698"/></filter>
          <filter id={`${id}-ag_fav_f6`} x="-27.7086" y="13.3597" width="157.119" height="162.029" filterUnits="userSpaceOnUse" colorInterpolationFilters="sRGB"><feGaussianBlur stdDeviation="12.297"/></filter>
          <filter id={`${id}-ag_fav_f7`} x="50.4638" y="16.981" width="87.3973" height="83.7738" filterUnits="userSpaceOnUse" colorInterpolationFilters="sRGB"><feGaussianBlur stdDeviation="11.0036"/></filter>
          <filter id={`${id}-ag_fav_f8`} x="34.2604" y="-28.457" width="116.701" height="104.506" filterUnits="userSpaceOnUse" colorInterpolationFilters="sRGB"><feGaussianBlur stdDeviation="9.29385"/></filter>
          <filter id={`${id}-ag_fav_f9`} x="-15.1522" y="-15.9493" width="77.2941" height="91.076" filterUnits="userSpaceOnUse" colorInterpolationFilters="sRGB"><feGaussianBlur stdDeviation="11.5027"/></filter>
        </defs>
      </>
    ),
  },
  // OpenCode, opencode-logo-transparent-light.svg / -dark.svg of https://opencode.ai/brand; both paths unchanged, the
  // view box is squared around the tall mark.
  opencode: {
    viewBox: "-30 0 300 300",
    draw: () => (
      <>
        <path className="brand-soft" d="M180 240H60V120H180V240Z" />
        <path d="M180 60H60V240H180V60ZM240 300H0V0H240V300Z" />
      </>
    ),
  },
};

/** The neutral stand-in: an openai-compatible or named connection, which names no known service. */
type Neutral = "connection";

const BRAND_OF: Record<string, Brand> = {
  "codex-cli": "openai",
  openai: "openai",
  openrouter: "openrouter",
  "claude-code": "claude",
  anthropic: "claude",
  claude: "claude",
  "claude-api": "claude",
  "antigravity-cli": "antigravity",
  opencode: "opencode",
  "opencode-api": "opencode",
};

/** Which mark a provider id shows; any other id (openai-compatible, a named connection) is a connection. */
export const brandOf = (provider: string): Brand | Neutral => BRAND_OF[provider] ?? "connection";

/** The small mark of the service `provider` names (a provider id or a connection name), decorative, beside its name. */
export function BrandIcon({ provider }: { provider: string }) {
  const brand = brandOf(provider);
  const id = `brand${useId().replace(/[^a-zA-Z0-9_-]/g, "")}`;
  const mark = brand === "connection" ? null : MARKS[brand];
  return (
    <span className="brand-mark" data-brand={brand} aria-hidden="true">
      {mark ? (
        <svg className="brand-icon" viewBox={mark.viewBox} focusable="false">
          {mark.draw(id)}
        </svg>
      ) : (
        <Icon name="link" />
      )}
    </span>
  );
}

/** A provider's name with its mark before it, for a line or a cell that names the service. */
export function ProviderName({ provider, children }: { provider: string; children?: ReactNode }) {
  return (
    <span className="provider-name">
      <BrandIcon provider={provider} />
      <span>{children ?? provider}</span>
    </span>
  );
}
