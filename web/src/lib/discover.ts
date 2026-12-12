import {
  BarChart3,
  BookOpen,
  Briefcase,
  CalendarCheck,
  Globe,
  Megaphone,
  PenLine,
  Search,
  Sparkles,
  TrendingUp,
  type LucideIcon,
} from "lucide-react";

/**
 * Discover is a set of starting points. Picking one only fills in the request
 * box; the person edits it and sends it like any other request.
 */
export interface DiscoverCategory {
  key: string;
  title: string;
  /** Short name for the category filter chips. */
  chip: string;
  description: string;
  icon: LucideIcon;
  prompts: string[];
}

export const DISCOVER_CATEGORIES: DiscoverCategory[] = [
  {
    key: "grow",
    title: "Grow my business",
    chip: "Grow",
    description: "Find customers, sharpen your offer, plan your next move.",
    icon: TrendingUp,
    prompts: [
      "Find 20 local businesses that could use my bookkeeping service and draft a short, friendly outreach email for each type.",
      "Review my pricing for a home cleaning business and suggest three packages with clear prices and what each includes.",
    ],
  },
  {
    key: "marketing",
    title: "Marketing and social media",
    chip: "Marketing",
    description: "Campaigns, posts and calendars that sound like you.",
    icon: Megaphone,
    prompts: [
      "Plan a month of Instagram posts for my bakery, with captions, hashtags and a posting calendar.",
      "Write a launch email sequence (three emails) for my new online yoga course.",
    ],
  },
  {
    key: "research",
    title: "Research and analysis",
    chip: "Research",
    description: "Answers with sources, comparisons and clear takeaways.",
    icon: Search,
    prompts: [
      "Compare the five most popular project management tools for a team of six, with prices, pros and cons, and a recommendation.",
      "Research the market for plant-based pet food in the UK: size, main brands, trends and gaps.",
    ],
  },
  {
    key: "content",
    title: "Create content",
    chip: "Content",
    description: "Articles, scripts, guides and newsletters.",
    icon: PenLine,
    prompts: [
      "Write a 1,200-word blog post on how first-time renters can save money, in a warm and practical tone.",
      "Draft a script for a three-minute YouTube video explaining compound interest to teenagers.",
    ],
  },
  {
    key: "build",
    title: "Build websites and applications",
    chip: "Websites and apps",
    description: "Landing pages, tools and small apps.",
    icon: Globe,
    prompts: [
      "Build a one-page website for my photography studio with a gallery, prices and a contact form.",
      "Create a simple web app that tracks weekly habits and shows a streak for each one.",
    ],
  },
  {
    key: "planning",
    title: "Business planning",
    chip: "Planning",
    description: "Plans, forecasts and pitch material.",
    icon: Briefcase,
    prompts: [
      "Write a one-year business plan for a mobile coffee cart, with startup costs and a monthly break-even estimate.",
      "Prepare a 10-slide pitch outline for a tutoring marketplace, with the key message for each slide.",
    ],
  },
  {
    key: "data",
    title: "Data and reports",
    chip: "Data",
    description: "Turn numbers into summaries and charts.",
    icon: BarChart3,
    prompts: [
      "Turn last quarter's sales figures (I'll paste them) into a short report with three charts and the main trends.",
      "Build a simple monthly budget spreadsheet for a freelancer with categories, totals and a savings target.",
    ],
  },
  {
    key: "productivity",
    title: "Personal productivity",
    chip: "Productivity",
    description: "Plans and routines that save you time.",
    icon: CalendarCheck,
    prompts: [
      "Plan a two-week trip to Japan on a mid-range budget, with a day-by-day itinerary and estimated costs.",
      "Create a weekly meal plan for a family of four with a shopping list, under $150 a week.",
    ],
  },
  {
    key: "learning",
    title: "Education and learning",
    chip: "Learning",
    description: "Study guides, lesson plans and explainers.",
    icon: BookOpen,
    prompts: [
      "Make a four-week study plan for learning basic Spanish, with daily 20-minute exercises.",
      "Write a lesson plan and a worksheet on the water cycle for 10-year-olds.",
    ],
  },
  {
    key: "custom",
    title: "Other custom work",
    chip: "Something else",
    description: "Anything else. Describe it in your own words.",
    icon: Sparkles,
    prompts: [],
  },
];

/** A few starters shown under the Home request box. */
export const HOME_EXAMPLE_PROMPTS: string[] = [
  DISCOVER_CATEGORIES[1]!.prompts[0]!,
  DISCOVER_CATEGORIES[2]!.prompts[0]!,
  DISCOVER_CATEGORIES[5]!.prompts[0]!,
];
