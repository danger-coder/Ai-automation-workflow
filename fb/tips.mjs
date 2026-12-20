/**
 * fb/tips.mjs
 * ─────────────────────────────────────────────────────────────
 * Frontend tip selection, near-duplicate rejection, caption building and
 * Google Flow image-prompt building.
 *
 * WHY A CURATED BANK rather than asking a model each run: the parent pipeline
 * already learned this lesson with TOPIC_BANK — left to itself, a model
 * converges on the same four tips and, worse, occasionally invents an API that
 * does not exist. Every snippet below is real, short enough to read on a phone,
 * and useful enough to be worth someone's tap. Rotation is handled the same way
 * topics are: remember recent picks on disk and avoid them.
 * ─────────────────────────────────────────────────────────────
 */

import { existsSync, readFileSync, writeFileSync } from "fs";
import { PATHS } from "./config.mjs";

// ─── THE BANK ────────────────────────────────────────────────────────────────
// id     – stable key, also the duplicate-prevention key for posting
// label  – the ONLY text the image generator is asked to render (keep it tiny)
// bad    – the before snippet (optional)
// good   – the after snippet
// why    – one sentence explaining the payoff

export const TIP_BANK = [
  // ─── JavaScript ──────────────────────────────────────────────────────────
  {
    id: "js-optional-chaining",
    area: "JavaScript",
    title: "JavaScript Tip: Optional Chaining",
    topic: "optional chaining for safe nested property access",
    label: "?.",
    bad: "user && user.profile && user.profile.name",
    good: "user?.profile?.name",
    why: "The chain short-circuits to undefined as soon as anything is null, so nested access stops throwing.",
    visual: "one long chained guard collapsing into a single short line",
    tags: ["JavaScript", "WebDev", "CodingTips"],
  },
  {
    id: "js-nullish-coalescing",
    area: "JavaScript",
    title: "JavaScript Tip: ?? vs ||",
    topic: "nullish coalescing keeping 0 and empty strings intact",
    label: "??",
    bad: "const qty = input || 1;   // 0 becomes 1",
    good: "const qty = input ?? 1;   // 0 stays 0",
    why: "|| replaces every falsy value, so 0 and \"\" get eaten. ?? only replaces null and undefined.",
    visual: "a zero surviving a default-value check",
    tags: ["JavaScript", "CodingTips", "WebDev"],
  },
  {
    id: "js-structured-clone",
    area: "JavaScript",
    title: "JavaScript Tip: structuredClone()",
    topic: "structuredClone replacing the JSON deep-copy hack",
    label: "clone",
    bad: "const copy = JSON.parse(JSON.stringify(obj));",
    good: "const copy = structuredClone(obj);",
    why: "The JSON round-trip silently destroys Dates, Maps, Sets and undefined. structuredClone keeps them.",
    visual: "a nested object being duplicated intact",
    tags: ["JavaScript", "WebDev", "CodingTips"],
  },
  {
    id: "js-array-at",
    area: "JavaScript",
    title: "JavaScript Tip: Array.at(-1)",
    topic: "Array.at(-1) for the last element",
    label: ".at(-1)",
    bad: "const last = arr[arr.length - 1];",
    good: "const last = arr.at(-1);",
    why: "Negative indexes count from the end, so you stop repeating the array's name twice in one expression.",
    visual: "an index pointer wrapping around to the end of a list",
    tags: ["JavaScript", "CodingTips", "WebDev"],
  },
  {
    id: "js-to-sorted",
    area: "JavaScript",
    title: "JavaScript Tip: toSorted()",
    topic: "toSorted sorting without mutating the original array",
    label: "toSorted",
    bad: "const sorted = [...items].sort();",
    good: "const sorted = items.toSorted();",
    why: "sort() mutates in place, which is how a \"read-only\" list ends up reordered. toSorted() returns a copy.",
    visual: "two lists side by side, one unchanged and one sorted",
    tags: ["JavaScript", "CodingTips", "WebDev"],
  },
  {
    id: "js-object-group-by",
    area: "JavaScript",
    title: "JavaScript Tip: Object.groupBy()",
    topic: "Object.groupBy replacing reduce-into-an-object boilerplate",
    label: "groupBy",
    bad: "items.reduce((acc, i) => {\n  (acc[i.type] ??= []).push(i);\n  return acc;\n}, {});",
    good: "Object.groupBy(items, i => i.type);",
    why: "Grouping is a one-liner now — no accumulator, no mutation, no reduce to re-read in six months.",
    visual: "a scattered pile of items sorting itself into labelled buckets",
    tags: ["JavaScript", "CodingTips", "WebDev"],
  },
  {
    id: "js-promise-allsettled",
    area: "JavaScript",
    title: "JavaScript Tip: Promise.allSettled()",
    topic: "allSettled when one failed request must not kill the rest",
    label: "allSettled",
    bad: "await Promise.all(requests);  // one 500 kills all",
    good: "await Promise.allSettled(requests);",
    why: "Promise.all rejects on the first failure and throws the successes away. allSettled hands you every outcome.",
    visual: "several parallel request lanes, one red, the rest still finishing",
    tags: ["JavaScript", "WebDev", "CodingTips"],
  },
  {
    id: "js-abort-controller",
    area: "JavaScript",
    title: "JavaScript Tip: AbortController",
    topic: "AbortController cancelling a stale fetch",
    label: "abort()",
    good: "const c = new AbortController();\nfetch(url, { signal: c.signal });\n// later\nc.abort();",
    why: "Without it a slow response lands after the user has moved on and overwrites fresh data with stale data.",
    visual: "an in-flight network request being cut off mid-flight",
    tags: ["JavaScript", "WebDev", "Frontend"],
  },
  {
    id: "js-intl-relative-time",
    area: "JavaScript",
    title: "JavaScript Tip: Intl.RelativeTimeFormat",
    topic: "Intl.RelativeTimeFormat replacing a hand-written time-ago helper",
    label: "2h ago",
    bad: "// 40 lines of if (diff < 60) …",
    good: "new Intl.RelativeTimeFormat('en')\n  .format(-2, 'hour');  // \"2 hours ago\"",
    why: "The browser already knows every language's rules for this. Your helper only knows English.",
    visual: "a clock turning into a short human phrase",
    tags: ["JavaScript", "WebDev", "CodingTips"],
  },
  {
    id: "js-intl-number-format",
    area: "JavaScript",
    title: "JavaScript Tip: Intl.NumberFormat",
    topic: "Intl.NumberFormat for currency instead of manual string work",
    label: "$1,234",
    bad: "'$' + n.toFixed(2).replace(/\\B(?=(\\d{3})+(?!\\d))/g, ',')",
    good: "new Intl.NumberFormat('en-US', {\n  style: 'currency', currency: 'USD'\n}).format(n);",
    why: "Handles separators, decimal rules and currency placement per locale — the regex handles exactly one.",
    visual: "a raw number becoming a cleanly formatted price",
    tags: ["JavaScript", "WebDev", "CodingTips"],
  },
  {
    id: "js-debounce-input",
    area: "JavaScript",
    title: "JavaScript Tip: Debounce Your Search Input",
    topic: "debouncing an input so it stops firing on every keystroke",
    label: "debounce",
    bad: "input.oninput = () => search(input.value);",
    good: "let t;\ninput.oninput = () => {\n  clearTimeout(t);\n  t = setTimeout(() => search(input.value), 300);\n};",
    why: "Typing \"shoes\" fires five requests without it. With it, one — and your API bill notices.",
    visual: "a burst of rapid events collapsing into one",
    tags: ["JavaScript", "WebPerformance", "Frontend"],
  },
  {
    id: "js-event-delegation",
    area: "JavaScript",
    title: "JavaScript Tip: Event Delegation",
    topic: "one delegated listener instead of one per list item",
    label: "1 listener",
    bad: "items.forEach(el =>\n  el.addEventListener('click', onClick));",
    good: "list.addEventListener('click', e => {\n  const item = e.target.closest('.item');\n  if (item) onClick(item);\n});",
    why: "One listener covers a thousand rows, and it keeps working for rows added after page load.",
    visual: "a single connection point serving a long list",
    tags: ["JavaScript", "WebPerformance", "DOM"],
  },
  {
    id: "js-localstorage-parse-guard",
    area: "JavaScript",
    title: "JavaScript Tip: Guard Your JSON.parse",
    topic: "JSON.parse crashing on an empty localStorage key",
    label: "try {}",
    bad: "const data = JSON.parse(localStorage.getItem('k'));",
    good: "let data = null;\ntry { data = JSON.parse(localStorage.getItem('k') ?? 'null'); }\ncatch { data = null; }",
    why: "A missing key returns null and a half-written value returns garbage — both throw and take the page with them.",
    visual: "a defensive barrier around a parsing step",
    tags: ["JavaScript", "WebDev", "Debugging"],
  },

  // ─── CSS ─────────────────────────────────────────────────────────────────
  {
    id: "css-clamp-fluid-type",
    area: "CSS",
    title: "CSS Tip: clamp() for Fluid Type",
    topic: "clamp() giving fluid typography with no media queries",
    label: "clamp()",
    bad: "h1 { font-size: 2rem; }\n@media (min-width: 768px) {\n  h1 { font-size: 3rem; }\n}",
    good: "h1 {\n  font-size: clamp(2rem, 5vw, 3.5rem);\n}",
    why: "One line scales smoothly between a floor and a ceiling, instead of snapping at breakpoints.",
    visual: "a headline scaling smoothly between a narrow and wide layout",
    tags: ["CSS", "ResponsiveDesign", "WebDev"],
  },
  {
    id: "css-aspect-ratio",
    area: "CSS",
    title: "CSS Tip: aspect-ratio",
    topic: "aspect-ratio killing the padding-top percentage hack",
    label: "16 / 9",
    bad: ".box { padding-top: 56.25%; position: relative; }",
    good: ".box { aspect-ratio: 16 / 9; }",
    why: "Holds proportion natively, so images and embeds stop collapsing before they load.",
    visual: "a media box holding its proportions as the layout resizes",
    tags: ["CSS", "ResponsiveDesign", "WebDev"],
  },
  {
    id: "css-has-parent-selector",
    area: "CSS",
    title: "CSS Tip: The :has() Parent Selector",
    topic: "the :has() parent selector replacing a JavaScript class toggle",
    label: ":has()",
    bad: "// JS: card.classList.toggle('has-image', !!img)",
    good: ".card:has(img) { padding-top: 0; }",
    why: "CSS can finally style a parent based on its children — deleting a whole category of class-toggling JS.",
    visual: "a parent container reacting to what is inside it",
    tags: ["CSS", "WebDev", "Frontend"],
  },
  {
    id: "css-text-wrap-balance",
    area: "CSS",
    title: "CSS Tip: text-wrap: balance",
    topic: "text-wrap balance fixing a one-word-orphan heading",
    label: "balance",
    bad: "/* heading wraps with one lonely word */",
    good: "h1, h2 { text-wrap: balance; }",
    why: "The browser evens out line lengths, which kills the orphaned last word designers keep flagging.",
    visual: "a two-line heading with evenly balanced lines",
    tags: ["CSS", "Typography", "WebDev"],
  },
  {
    id: "css-dvh-mobile",
    area: "CSS",
    title: "CSS Tip: 100dvh Beats 100vh",
    topic: "100vh breaking on mobile browsers and 100dvh fixing it",
    label: "100dvh",
    bad: ".hero { height: 100vh; }",
    good: ".hero { height: 100dvh; }",
    why: "100vh ignores the mobile URL bar, so your hero gets clipped. dvh tracks the viewport that actually exists.",
    visual: "a full-height mobile screen fitting correctly",
    tags: ["CSS", "MobileWeb", "ResponsiveDesign"],
  },
  {
    id: "css-flex-min-width",
    area: "CSS",
    title: "CSS Tip: min-width: 0 on Flex Children",
    topic: "flex text overflowing until you set min-width: 0",
    label: "min-w: 0",
    bad: ".child { overflow: hidden; }  /* still overflows */",
    good: ".child { min-width: 0; overflow: hidden; }",
    why: "Flex items default to min-width:auto, which refuses to shrink below their content — so ellipsis never kicks in.",
    visual: "a long text label truncating neatly inside a flex row",
    tags: ["CSS", "Flexbox", "Debugging"],
  },
  {
    id: "css-flex-shrink-icon",
    area: "CSS",
    title: "CSS Tip: Stop Your Icons Squashing",
    topic: "an icon squashed in flexbox until you set flex-shrink: 0",
    label: "shrink: 0",
    bad: ".icon { width: 24px; }  /* squashes anyway */",
    good: ".icon { width: 24px; flex-shrink: 0; }",
    why: "Flex children shrink by default, and a 24px icon becomes 11px next to long text.",
    visual: "an icon keeping its size beside a long text label",
    tags: ["CSS", "Flexbox", "WebDev"],
  },
  {
    id: "css-scroll-snap",
    area: "CSS",
    title: "CSS Tip: Carousels With Zero JS",
    topic: "scroll-snap building a carousel without JavaScript",
    label: "snap",
    good: ".track {\n  display: flex;\n  overflow-x: auto;\n  scroll-snap-type: x mandatory;\n}\n.slide { scroll-snap-align: center; }",
    why: "Native momentum, native accessibility, no library — and it works before your JS bundle arrives.",
    visual: "horizontal slides snapping cleanly into place",
    tags: ["CSS", "WebDev", "Frontend"],
  },
  {
    id: "css-stacking-context-zindex",
    area: "CSS",
    title: "CSS Tip: Why z-index Does Nothing",
    topic: "z-index failing because a parent created a stacking context",
    label: "z-index",
    bad: ".modal { z-index: 9999; }  /* still behind */",
    good: "/* a parent with transform/filter/opacity\n   traps its children. Fix the parent. */",
    why: "transform, filter, opacity and will-change all create a stacking context your child can never escape.",
    visual: "a layered stack where one group is trapped beneath another",
    tags: ["CSS", "Debugging", "Frontend"],
  },
  {
    id: "css-sticky-overflow",
    area: "CSS",
    title: "CSS Tip: Sticky Silently Failing",
    topic: "position sticky failing inside an overflow: hidden parent",
    label: "sticky",
    bad: ".wrap { overflow: hidden; }\n.bar  { position: sticky; top: 0; }",
    good: "/* remove overflow:hidden, or use\n   overflow: clip on the wrapper */",
    why: "Any scrollable or clipped ancestor becomes sticky's container, so it sticks to something you cannot see.",
    visual: "a header pinned to the top of a scrolling column",
    tags: ["CSS", "Debugging", "Frontend"],
  },
  {
    id: "css-content-visibility",
    area: "CSS",
    title: "CSS Tip: content-visibility: auto",
    topic: "content-visibility skipping offscreen render work",
    label: "skip",
    good: ".card {\n  content-visibility: auto;\n  contain-intrinsic-size: 400px;\n}",
    why: "The browser skips layout and paint for offscreen sections — a long page gets dramatically cheaper for one line.",
    visual: "offscreen sections greyed out as unrendered work",
    tags: ["CSS", "WebPerformance", "Frontend"],
  },
  {
    id: "css-prefers-reduced-motion",
    area: "Accessibility",
    title: "A11y Tip: Respect prefers-reduced-motion",
    topic: "prefers-reduced-motion respected in CSS animation",
    label: "motion",
    good: "@media (prefers-reduced-motion: reduce) {\n  * { animation: none !important;\n      transition: none !important; }\n}",
    why: "For some users your parallax is not delight, it is motion sickness. The OS already told you — just listen.",
    visual: "an animation setting being honoured, motion stilled",
    tags: ["Accessibility", "CSS", "WebDev"],
  },
  {
    id: "css-focus-visible",
    area: "Accessibility",
    title: "A11y Tip: :focus-visible, Not outline: none",
    topic: "focus-visible keeping keyboard focus rings while hiding mouse ones",
    label: "focus",
    bad: "button:focus { outline: none; }",
    good: "button:focus-visible {\n  outline: 2px solid currentColor;\n}",
    why: "Killing the outline strands every keyboard user. focus-visible shows the ring only when it is actually needed.",
    visual: "a keyboard focus ring on a button",
    tags: ["Accessibility", "CSS", "WebDev"],
  },

  // ─── HTML ────────────────────────────────────────────────────────────────
  {
    id: "html-native-dialog",
    area: "HTML",
    title: "HTML Tip: The Native <dialog>",
    topic: "the native dialog element replacing a hand-rolled div modal",
    label: "<dialog>",
    bad: "<div class=\"modal-overlay\"> … 80 lines of JS …",
    good: "<dialog id=\"m\">…</dialog>\n<script>m.showModal()</script>",
    why: "You get focus trapping, Escape to close, and the top layer for free — all the parts hand-rolled modals get wrong.",
    visual: "a clean modal dialog centred over dimmed content",
    tags: ["HTML", "Accessibility", "WebDev"],
  },
  {
    id: "html-img-dimensions",
    area: "Performance",
    title: "Performance Tip: Always Size Your Images",
    topic: "images without width and height causing layout shift",
    label: "CLS",
    bad: "<img src=\"hero.jpg\" alt=\"\">",
    good: "<img src=\"hero.jpg\" width=\"1200\" height=\"630\" alt=\"\">",
    why: "Without dimensions the browser cannot reserve space, so your content jumps as images land. That is your CLS score.",
    visual: "a layout holding still while an image loads into reserved space",
    tags: ["WebPerformance", "HTML", "CoreWebVitals"],
  },
  {
    id: "html-lazy-loading",
    area: "Performance",
    title: "Performance Tip: Lazy-Load Below the Fold",
    topic: "loading lazy and decoding async on below-the-fold images",
    label: "lazy",
    good: "<img src=\"…\" loading=\"lazy\"\n     decoding=\"async\" alt=\"\">",
    why: "Two attributes stop twenty offscreen images competing with the content the user can actually see.",
    visual: "images loading only as they approach the viewport",
    tags: ["WebPerformance", "HTML", "Frontend"],
  },
  {
    id: "html-inert-attribute",
    area: "Accessibility",
    title: "A11y Tip: The inert Attribute",
    topic: "the inert attribute trapping focus behind a modal",
    label: "inert",
    good: "<main inert>…</main>\n<dialog open>…</dialog>",
    why: "inert removes a whole subtree from focus and the accessibility tree, so Tab cannot wander behind your modal.",
    visual: "background content marked unreachable while a dialog is open",
    tags: ["Accessibility", "HTML", "WebDev"],
  },
  {
    id: "html-form-preventdefault",
    area: "JavaScript",
    title: "JavaScript Tip: The Reloading Form",
    topic: "a form reloading the page because preventDefault was missing",
    label: "prevent",
    bad: "form.onsubmit = () => save();  // page reloads",
    good: "form.onsubmit = (e) => {\n  e.preventDefault();\n  save();\n};",
    why: "A submit event navigates by default, so your fetch is cancelled mid-flight by the reload it caused.",
    visual: "a form submitting without the page reloading",
    tags: ["JavaScript", "HTML", "Debugging"],
  },

  // ─── React ───────────────────────────────────────────────────────────────
  {
    id: "react-key-index",
    area: "React",
    title: "React Tip: Never key={index}",
    topic: "React key index corrupting a list on reorder",
    label: "key",
    bad: "items.map((it, i) => <Row key={i} …/>)",
    good: "items.map(it => <Row key={it.id} …/>)",
    why: "Index keys tie state to position, so deleting row 2 leaves row 3 wearing row 2's input value.",
    visual: "a reordered list keeping each row's own state",
    tags: ["React", "JavaScript", "Frontend"],
  },
  {
    id: "react-functional-setstate",
    area: "React",
    title: "React Tip: The Stale Closure Fix",
    topic: "a stale closure in setState fixed by the functional updater",
    label: "prev =>",
    bad: "setCount(count + 1);  // stale in async code",
    good: "setCount(prev => prev + 1);",
    why: "count is frozen at render time. The updater form always receives the current value instead.",
    visual: "a counter incrementing correctly from its latest value",
    tags: ["React", "JavaScript", "Debugging"],
  },
  {
    id: "react-useeffect-cleanup",
    area: "React",
    title: "React Tip: Clean Up Your Effects",
    topic: "setInterval leaking because useEffect never cleaned up",
    label: "cleanup",
    bad: "useEffect(() => {\n  setInterval(tick, 1000);\n}, []);",
    good: "useEffect(() => {\n  const id = setInterval(tick, 1000);\n  return () => clearInterval(id);\n}, []);",
    why: "Without the return, every remount stacks another timer and they all keep firing forever.",
    visual: "a timer being torn down as a component unmounts",
    tags: ["React", "JavaScript", "Debugging"],
  },
  {
    id: "react-useref-no-rerender",
    area: "React",
    title: "React Tip: useRef for Non-Render State",
    topic: "useRef for a value that should never trigger a rerender",
    label: "useRef",
    bad: "const [id, setId] = useState(null);  // rerenders",
    good: "const id = useRef(null);\nid.current = timer;",
    why: "Timer handles, scroll positions and previous values do not belong on screen — so they do not belong in state.",
    visual: "a stored value that does not cause a re-render",
    tags: ["React", "WebPerformance", "Frontend"],
  },
  {
    id: "react-effect-dependency",
    area: "React",
    title: "React Tip: The Infinite Render Loop",
    topic: "an infinite render loop from a missing useEffect dependency",
    label: "deps",
    bad: "useEffect(() => {\n  setTotal(price * qty);\n});  // no dep array",
    good: "useEffect(() => {\n  setTotal(price * qty);\n}, [price, qty]);",
    why: "An effect that sets state with no dependency array re-runs after every render it just caused.",
    visual: "a render cycle settling instead of looping",
    tags: ["React", "Debugging", "JavaScript"],
  },

  // ─── Next.js ─────────────────────────────────────────────────────────────
  {
    id: "next-image-priority",
    area: "Next.js",
    title: "Next.js Tip: priority on Your LCP Image",
    topic: "next/image priority on the largest above-the-fold image",
    label: "priority",
    bad: "<Image src={hero} alt=\"\" />",
    good: "<Image src={hero} alt=\"\" priority />",
    why: "next/image lazy-loads by default, which delays the one image your LCP score is actually measuring.",
    visual: "a hero image loading first, ahead of the rest",
    tags: ["NextJS", "WebPerformance", "React"],
  },
  {
    id: "next-dynamic-import",
    area: "Next.js",
    title: "Next.js Tip: Defer the Heavy Stuff",
    topic: "dynamic import keeping a heavy component out of the first bundle",
    label: "dynamic",
    bad: "import Chart from './Chart';  // in every bundle",
    good: "const Chart = dynamic(() => import('./Chart'),\n  { ssr: false });",
    why: "A charting library nobody scrolled to should not delay the page becoming interactive.",
    visual: "a heavy module loading separately, after the page is ready",
    tags: ["NextJS", "WebPerformance", "React"],
  },

  // ─── Browser APIs / DOM ──────────────────────────────────────────────────
  {
    id: "api-intersection-observer",
    area: "Browser APIs",
    title: "Browser API Tip: IntersectionObserver",
    topic: "IntersectionObserver replacing a scroll event listener",
    label: "observe",
    bad: "window.onscroll = () => {\n  if (el.getBoundingClientRect().top < 500) …\n};",
    good: "new IntersectionObserver(([e]) => {\n  if (e.isIntersecting) reveal();\n}).observe(el);",
    why: "Scroll handlers run on every frame and force layout. The observer fires only when visibility actually changes.",
    visual: "an element being detected as it enters the viewport",
    tags: ["BrowserAPIs", "WebPerformance", "JavaScript"],
  },
  {
    id: "api-passive-listeners",
    area: "Performance",
    title: "Performance Tip: Passive Listeners",
    topic: "passive event listeners unblocking scroll",
    label: "passive",
    bad: "el.addEventListener('touchstart', fn);",
    good: "el.addEventListener('touchstart', fn,\n  { passive: true });",
    why: "The browser otherwise waits to see if you will preventDefault before it dares to scroll.",
    visual: "smooth uninterrupted scrolling on a touch device",
    tags: ["WebPerformance", "JavaScript", "MobileWeb"],
  },
  {
    id: "api-request-animation-frame",
    area: "Performance",
    title: "Performance Tip: rAF, Not setInterval",
    topic: "requestAnimationFrame replacing setInterval for animation",
    label: "rAF",
    bad: "setInterval(step, 16);",
    good: "const loop = () => {\n  step();\n  requestAnimationFrame(loop);\n};\nrequestAnimationFrame(loop);",
    why: "rAF syncs to the display's refresh and pauses in background tabs. setInterval drifts and drains battery.",
    visual: "animation frames aligned to the display refresh",
    tags: ["WebPerformance", "JavaScript", "Animation"],
  },
  {
    id: "css-animate-transform",
    area: "Performance",
    title: "Performance Tip: Animate transform, Not top",
    topic: "animating transform instead of top and left",
    label: "GPU",
    bad: ".box { transition: top .3s; }",
    good: ".box { transition: transform .3s; }",
    why: "top and left trigger layout on every frame. transform is composited — same motion, none of the reflow.",
    visual: "smooth movement compared against janky movement",
    tags: ["WebPerformance", "CSS", "Animation"],
  },

  // ─── Git / debugging ─────────────────────────────────────────────────────
  {
    id: "git-restore-staged",
    area: "Git",
    title: "Git Tip: Unstage Without Losing Work",
    topic: "git restore --staged instead of a destructive reset",
    label: "restore",
    bad: "git reset --hard   # your changes are gone",
    good: "git restore --staged .   # unstages, keeps edits",
    why: "reset --hard throws the working tree away. restore --staged only touches the index.",
    visual: "staged changes returning safely to the working tree",
    tags: ["Git", "DevTips", "WebDev"],
  },
  {
    id: "git-switch-create",
    area: "Git",
    title: "Git Tip: git switch -c",
    topic: "git switch for branches instead of the overloaded checkout",
    label: "switch",
    bad: "git checkout -b feature   # also does 9 other things",
    good: "git switch -c feature",
    why: "checkout moves branches AND restores files, which is how people nuke work by accident. switch only does branches.",
    visual: "a clean branch pointer moving to a new branch",
    tags: ["Git", "DevTips", "WebDev"],
  },
  {
    id: "debug-console-table",
    area: "Debugging",
    title: "Debugging Tip: console.table()",
    topic: "console.table for arrays of objects",
    label: "table",
    bad: "console.log(users);  // a wall of nesting",
    good: "console.table(users);",
    why: "Arrays of objects render as a sortable grid, so you can actually see which row is wrong.",
    visual: "structured data laid out as a readable table",
    tags: ["Debugging", "JavaScript", "DevTips"],
  },
  {
    id: "debug-duplicate-listeners",
    area: "Debugging",
    title: "Debugging Tip: One Click, Three Handlers",
    topic: "duplicate event listeners firing one click three times",
    label: "x3",
    bad: "// addEventListener called on every render",
    good: "el.addEventListener('click', fn);\n// and on teardown:\nel.removeEventListener('click', fn);",
    why: "Listeners stack silently. Three identical handlers means three API calls from one tap.",
    visual: "a single click producing exactly one action",
    tags: ["Debugging", "JavaScript", "Frontend"],
  },
];

// ─── SIMILARITY / HISTORY ────────────────────────────────────────────────────

const STOP_WORDS = new Set([
  "the", "a", "an", "and", "or", "of", "to", "in", "on", "for", "with", "your",
  "you", "it", "is", "are", "that", "this", "not", "no", "instead", "use",
  "using", "tip", "css", "js", "javascript", "html", "react", "nextjs", "next",
]);

function tokenize(text) {
  return new Set(
    String(text || "")
      .toLowerCase()
      .replace(/[^a-z0-9\s-]/g, " ")
      .split(/\s+/)
      .filter((w) => w.length > 2 && !STOP_WORDS.has(w))
  );
}

/** Jaccard overlap — cheap, dependency-free, and good enough for this job. */
function similarity(a, b) {
  if (a.size === 0 || b.size === 0) return 0;
  let shared = 0;
  for (const token of a) if (b.has(token)) shared++;
  return shared / (a.size + b.size - shared);
}

const fingerprintOf = (tip) =>
  tokenize(`${tip.title} ${tip.topic} ${tip.why} ${tip.area}`);

function readTipHistory() {
  try {
    const parsed = JSON.parse(readFileSync(PATHS.tipHistory, "utf8"));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

const HISTORY_SIZE = Number(process.env.FB_TIP_HISTORY_SIZE || 25);
const SIMILARITY_THRESHOLD = Number(process.env.FB_TIP_SIMILARITY || 0.5);
// Lower bar for "is this the same thing today's Reel is about" — posting the
// Reel and a text tip on the same idea an hour apart reads as a bug.
const TOPIC_OVERLAP_THRESHOLD = Number(process.env.FB_TIP_TOPIC_OVERLAP || 0.34);

/** Recent tips, newest first — handed to the generator as topics to avoid. */
export function readTipHistoryPublic() {
  return readTipHistory();
}

export function rememberTip(tip) {
  const entry = {
    id: tip.id,
    title: tip.title,
    topic: tip.topic,
    at: new Date().toISOString(),
  };
  const next = [entry, ...readTipHistory().filter((t) => t.id !== tip.id)].slice(0, HISTORY_SIZE);
  try {
    writeFileSync(PATHS.tipHistory, JSON.stringify(next, null, 2) + "\n", "utf8");
  } catch {
    /* a missed history write only risks an earlier repeat */
  }
}

/**
 * Picks a tip that is neither a repeat nor a near-repeat of recent ones.
 *
 *   1. drop anything whose id is already in history
 *   2. drop anything scoring above the similarity threshold against history
 *      (this is the "near-duplicate" rule — "clamp() for type" and "fluid
 *      typography with clamp" are the same post to a reader)
 *   3. drop anything that overlaps today's video topic, so the Reel and the
 *      tip post are not saying the same thing an hour apart
 *   4. if that leaves nothing, fall back to the least-recently-used tip
 *
 * FB_TIP_ID pins a specific tip, which is what the test plan uses.
 */
export function pickTip({ videoTopic = null, history = null } = {}) {
  if (process.env.FB_TIP_ID) {
    const forced = TIP_BANK.find((t) => t.id === process.env.FB_TIP_ID);
    if (forced) return { tip: forced, reason: "pinned via FB_TIP_ID" };
    throw new Error(
      `FB_TIP_ID="${process.env.FB_TIP_ID}" is not in the tip bank. ` +
      `Known ids: ${TIP_BANK.map((t) => t.id).join(", ")}`
    );
  }

  const past = history ?? readTipHistory();
  const pastIds = new Set(past.map((t) => t.id));
  const pastPrints = past.map((t) => tokenize(`${t.title} ${t.topic}`));
  const topicPrint = videoTopic ? tokenize(videoTopic) : null;

  const rejected = [];
  const eligible = [];

  for (const tip of TIP_BANK) {
    if (pastIds.has(tip.id)) {
      rejected.push({ id: tip.id, why: "already posted recently" });
      continue;
    }

    const print = fingerprintOf(tip);

    let worst = 0;
    for (const pastPrint of pastPrints) worst = Math.max(worst, similarity(print, pastPrint));
    if (worst > SIMILARITY_THRESHOLD) {
      rejected.push({ id: tip.id, why: `too similar to a recent tip (${worst.toFixed(2)})` });
      continue;
    }

    if (topicPrint) {
      // Compared against the tip's own topic line rather than its full
      // fingerprint: the why/area text dilutes the score enough that a tip
      // saying *exactly* what today's Reel says still slipped through.
      const overlap = similarity(tokenize(`${tip.topic} ${tip.title}`), topicPrint);
      if (overlap > TOPIC_OVERLAP_THRESHOLD) {
        rejected.push({ id: tip.id, why: `overlaps today's video topic (${overlap.toFixed(2)})` });
        continue;
      }
    }

    eligible.push(tip);
  }

  if (eligible.length > 0) {
    const tip = eligible[Math.floor(Math.random() * eligible.length)];
    return { tip, reason: `chosen from ${eligible.length} eligible tip(s)`, rejected };
  }

  // Bank exhausted: reuse the oldest thing in history rather than posting nothing.
  const lruId = past.at(-1)?.id;
  const tip = TIP_BANK.find((t) => t.id === lruId) || TIP_BANK[Math.floor(Math.random() * TIP_BANK.length)];
  return { tip, reason: "bank exhausted — reusing the least recently used tip", rejected };
}

// ─── CAPTION ─────────────────────────────────────────────────────────────────

const BASE_HASHTAGS = ["Frontend", "WebDevelopment"];

/**
 * Builds the Facebook post text. The actual code lives HERE, in the caption,
 * not in the image — image generators cannot be trusted to render code
 * correctly, and copy-pasteable text is more useful to a reader anyway.
 */
export function buildTipCaption(tip) {
  const lines = [`🔥 ${tip.title}`, ""];

  if (tip.bad) {
    lines.push("Instead of this:", tip.bad, "");
    lines.push("Do this:", tip.good, "");
  } else {
    lines.push("Try this:", tip.good, "");
  }

  lines.push(tip.why, "");
  lines.push("Follow the page for more frontend tips 👇");
  lines.push("");

  const tags = [...new Set([...(tip.tags || []), ...BASE_HASHTAGS])].slice(0, 6);
  lines.push(tags.map((t) => `#${t.replace(/[^A-Za-z0-9]/g, "")}`).join(" "));

  return lines.join("\n");
}

// ─── GOOGLE FLOW IMAGE PROMPT ────────────────────────────────────────────────

/**
 * Builds the Flow prompt from the selected tip.
 *
 * The hard-won rule encoded here: ask for almost no text. Image models garble
 * anything longer than a few characters, and a graphic with mangled code is
 * worse than one with none. So the prompt describes the *concept* visually and
 * permits exactly one short label — tip.label, a handful of characters at most.
 */
export function buildImagePrompt(tip, aspect = "1:1") {
  return [
    `A ${aspect} square social graphic for a frontend web-development audience.`,
    `Subject: ${tip.visual}.`,
    `Theme: ${tip.area} — modern web development.`,
    "Style: clean, minimal, high-end developer aesthetic. Dark charcoal background",
    "with a subtle cool gradient, soft ambient glow, crisp geometric composition,",
    "generous negative space, one clear focal point, shallow depth, editorial quality.",
    "Palette: deep near-black background with neon green and electric cyan accents.",
    `Text: render ONLY the short label "${tip.label}" once, large, centred,`,
    "in a clean bold monospace typeface, perfectly spelled and sharply legible.",
    "Absolutely no other text, no paragraphs, no code blocks, no captions,",
    "no UI chrome, no watermarks, no logos, no brand marks, no signatures.",
    "No people, no hands, no keyboards, no coffee cups, no desk props,",
    "no stock-photo clichés, no clutter.",
    "Flat modern vector-meets-3D look, sharp focus, high detail, no blur, no noise.",
  ].join(" ");
}

/** Everything the tip workflow needs, in one object. */
export function buildTipPayload(tip, aspect = "1:1") {
  return {
    id: tip.id,
    area: tip.area,
    title: tip.title,
    topic: tip.topic,
    label: tip.label,
    bad: tip.bad || null,
    good: tip.good,
    why: tip.why,
    caption: buildTipCaption(tip),
    imagePrompt: buildImagePrompt(tip, aspect),
  };
}
