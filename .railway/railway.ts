import { defineRailway, github, project, service } from "railway/iac";

// This repository manages only its own resources in the environment. Other
// repositories export their own partial name.
// See https://docs.railway.com/infrastructure-as-code#multi-repo-projects
export const partial = "worker";

const source = github("estudiovisivodev/openreply", {
  branch: "main",
  checkSuites: false,
});

const region = { "us-east4-eqdc4a": 1 };

export default defineRailway(() => {
  // The dashboard, the OAuth callback and the Meta webhook. The only service
  // that takes inbound traffic, so it is the only one with a domain.
  const web = service("web", {
    source,
    build: { buildCommand: "npm run build", builder: "RAILPACK" },
    start: "npm run start",
    // Not /api/health: that route reports 503 whenever the worker's heartbeat
    // is stale, which would have Railway restart a perfectly healthy web app
    // every time the worker hiccups.
    healthcheckPath: "/",
    replicas: region,
  });

  // Consumes the BullMQ queue and sends the DMs. Has to stay up, which is why
  // this never ran on Vercel.
  const worker = service("worker", {
    source,
    build: { buildCommand: "npm run db:generate", builder: "RAILPACK" },
    start: "npm run worker",
    replicas: region,
  });

  // The scheduler for /api/cron. Off Vercel nothing reads the "crons" block in
  // vercel.json, so without this refresh-tokens never runs and every Instagram
  // token silently expires. Built from the Dockerfile because the script calls
  // wget, which the Railpack image does not ship.
  const cron = service("cron", {
    source,
    build: { builder: "DOCKERFILE", dockerfilePath: "Dockerfile" },
    start: "sh scripts/cron.sh",
    replicas: region,
  });

  return project("openreply", {
    variables: { managed: false },
    resources: [web, worker, cron],
  });
});
