import { defineRailway, github, project, service } from "railway/iac";
// This repository manages only its own resources in the environment. Other
// repositories export their own partial name.
// See https://docs.railway.com/infrastructure-as-code#multi-repo-projects
export const partial = "worker";
export default defineRailway(() => {
  const worker = service("worker", {
    source: github("estudiovisivodev/openreply", { branch: "main", checkSuites: false }),
    build: { buildCommand: "npm run db:generate", buildEnvironment: "V3", builder: "RAILPACK" },
    start: "npm run worker",
    replicas: { "us-east4-eqdc4a": 1 },
  });

  return project("openreply", {
    variables: { managed: false },
    resources: [worker],
  });
});
