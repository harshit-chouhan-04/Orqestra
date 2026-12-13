import { Eye, PenLine, ShieldCheck, Wallet, type LucideIcon } from "lucide-react";
import { SPEND_LIMIT_NOTE } from "./spend";

/**
 * What Home says about Orqestra itself. Every line here describes something the
 * product really does today; keep it that way when the product changes.
 */
export const PLATFORM_INTRO_PARTS: Array<{ text: string; emphasis?: boolean }> = [
  { text: "A team of " },
  { text: "AI specialists", emphasis: true },
  { text: " you bring in for one piece of work at a time. Tell us what you need; your Planner turns it into a plan with a cost estimate, and nothing starts until " },
  { text: "you approve it.", emphasis: true },
];

export const PLATFORM_INTRO = PLATFORM_INTRO_PARTS.map((part) => part.text).join("");

export const PLATFORM_FACTS: Array<{ mark: string; text: string }> = [
  { mark: "01", text: "One plan, in plain words, with a cost estimate before any work starts." },
  { mark: "02", text: "Specialists chosen for each request, working together on its steps." },
  { mark: "03", text: "Results you can read, download and ask to change." },
];

export const HOW_IT_WORKS: Array<{ title: string; body: string }> = [
  { title: "Tell us what you need", body: "Write it the way you'd say it, and add files if you have them. No forms, no settings." },
  { title: "Get a plan and an estimate", body: "Your Planner asks what it needs to know, then lists the steps, the specialists and what it should cost." },
  { title: "Approve and start", body: "Ask for a different plan as often as you like. Work starts only when you approve it and set a spending limit." },
  { title: "Follow it in one conversation", body: "Progress, questions for you and finished results arrive in the request's conversation." },
];

export const IN_CONTROL: Array<{ icon: LucideIcon; title: string; body: string }> = [
  { icon: Eye, title: "See the plan and the cost first", body: "Approving a plan spends nothing. You read every step before your team starts." },
  { icon: Wallet, title: "A spending limit you set", body: SPEND_LIMIT_NOTE },
  { icon: ShieldCheck, title: "Your OK before it acts", body: "A step that would act for you, such as publishing a result, waits for you to confirm it." },
  { icon: PenLine, title: "Change course any time", body: "Ask for changes while work runs, or cancel. You see what changes, and what it costs, before anything switches." },
];

