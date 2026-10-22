import type { Metadata } from "next";
import type { FC, ReactNode } from "react";

import { APP_NAME } from "@/lib/constants";
import { LandingMotionProvider } from "@/components/landing/landing-motion-provider";

const TITLE = `${APP_NAME} — streaming chat backed by a LangGraph StateGraph`;
const DESCRIPTION =
  "Self-hostable enterprise chat platform for LangGraph agents. Features 4-tier intent routing with System-One decision models, streaming chat, dual-graph background execution, Knowledge Base (Hybrid + GraphRAG), Agent Evaluation Studio, cross-conversation memory, and observability waterfalls.";
const SITE_URL = process.env.SITE_URL ?? "https://ai.firetable.tech";
const OG_IMAGE = `${SITE_URL}/opengraph-image`;

export const metadata: Metadata = {
  metadataBase: new URL(SITE_URL),
  title: {
    default: TITLE,
    template: `%s · ${APP_NAME}`,
  },
  description: DESCRIPTION,
  applicationName: APP_NAME,
  keywords: [
    "LangGraph",
    "LangGraph.js",
    "System-One",
    "decision model",
    "clef-flash",
    "intent routing",
    "self-hosted",
    "chat agent",
    "AI agent",
    "streaming chat",
    "observability",
    "Knowledge Base",
    "GraphRAG",
    "Hybrid Search",
    "Evaluation Studio",
    "LLM-as-a-Judge",
    "Generative Engine Optimization",
    "GEO",
    "OpenAI",
  ],
  authors: [{ name: "FireTable" }],
  creator: "FireTable",
  publisher: "FireTable",
  alternates: {
    canonical: "/",
    types: {
      "text/markdown": "/llms.txt",
    },
  },
  robots: {
    index: true,
    follow: true,
    googleBot: {
      index: true,
      follow: true,
      "max-image-preview": "large",
      "max-snippet": -1,
    },
  },
  icons: {
    icon: [
      { url: "/icon.png", type: "image/png" },
      { url: "/logo.png", type: "image/png" },
    ],
    apple: "/logo.png",
  },
  openGraph: {
    title: APP_NAME,
    description: DESCRIPTION,
    type: "website",
    siteName: APP_NAME,
    url: SITE_URL,
    images: [{ url: OG_IMAGE, width: 1200, height: 630, alt: APP_NAME }],
  },
  twitter: {
    card: "summary_large_image",
    title: APP_NAME,
    description: DESCRIPTION,
    images: [OG_IMAGE],
  },
};

// ponytail: JSON-LD SoftwareApplication schema. Sits in the route
// group layout so every marketing page inherits it. The two URLs
// point at the live app and the repo so crawlers can attach them
// to the entity.

const jsonLd = {
  "@context": "https://schema.org",
  "@type": "SoftwareApplication",
  name: APP_NAME,
  description: DESCRIPTION,
  url: SITE_URL,
  image: `${SITE_URL}/logo.png`,
  logo: `${SITE_URL}/logo.png`,
  applicationCategory: "DeveloperApplication",
  applicationSubCategory: "AI Agent Platform",
  operatingSystem: "Any",
  featureList: [
    "4-Tier Cascaded Intent Routing with System-One Decision Models (Clef-flash / Jev)",
    "Streaming chat UI powered by assistant-ui and LangGraph StateGraph",
    "Knowledge Base v3 with pgvector Hybrid Search & GraphRAG Entity Retrieval",
    "Agent Evaluation Studio with offline benchmarks and LLM-as-a-Judge rubrics",
    "Dual-graph background execution (chat turn + background memory summarization)",
    "Cross-conversation persistent profile memory (RFC 6902 JSON patch updates)",
    "End-to-end Observability waterfalls capturing LLM, tool, and chain spans",
    "Per-LLM-call credit quotas with rolling-window rate limits",
  ],
  offers: {
    "@type": "Offer",
    price: "0",
    priceCurrency: "USD",
  },
  author: { "@type": "Organization", name: "FireTable", logo: `${SITE_URL}/logo.png` },
  license: "https://opensource.org/licenses/MIT",
  codeRepository: "https://github.com/FireTable/langgraph-app",
};

// ponytail: route-group layout. The marketing subtree is public and
// gets its own metadata; the actual session check happens in
// `app/(marketing)/page.tsx` (the page decides header / hero CTA copy).
const MarketingLayout: FC<{ children: ReactNode }> = ({ children }) => (
  <LandingMotionProvider>
    <script
      type="application/ld+json"
      // JSON.stringify is safe here — the object is a literal under
      // our control, no user input.
      dangerouslySetInnerHTML={{ __html: JSON.stringify(jsonLd) }}
    />
    {children}
  </LandingMotionProvider>
);

export default MarketingLayout;
