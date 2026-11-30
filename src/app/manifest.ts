import type { MetadataRoute } from "next";

export default function manifest(): MetadataRoute.Manifest {
  return {
    name: "Signal Hub",
    short_name: "Signal Hub",
    description:
      "Private real-time signal dashboard for Telegram, X, market alerts, and holdings.",
    start_url: "/",
    scope: "/",
    display: "standalone",
    background_color: "#14161a",
    theme_color: "#14161a",
    icons: [
      {
        src: "/brand/signal-purple-192.png",
        sizes: "192x192",
        type: "image/png",
        purpose: "maskable",
      },
      {
        src: "/brand/signal-purple-512.png",
        sizes: "512x512",
        type: "image/png",
        purpose: "maskable",
      },
    ],
  };
}
