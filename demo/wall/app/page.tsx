import { Wall } from "./wall";

// Read the environment on each request, so one image works behind any hostname.
export const dynamic = "force-dynamic";

export default function Page() {
  return (
    <Wall
      gatewayUrl={process.env.ROSETTA_PUBLIC_URL ?? "http://localhost:8080"}
      environmentKey={process.env.FLAGSMITH_ENVIRONMENT_KEY ?? "rosetta-demo-key"}
      dashboardUrl={process.env.FLAGSMITH_DASHBOARD_URL ?? "http://localhost:8000"}
    />
  );
}
