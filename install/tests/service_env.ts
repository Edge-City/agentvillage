/** The settings with which a box of any community has every service the shared skills need (community_skills.ts); placeholders. */
export const EVERY_SERVICE: Readonly<Record<string, string>> = {
  EDGEOS_API_KEY: "placeholder", EDGE_AGENT_CONTROL_PLANE_URL: "https://cp.example.org", ADMIN_TOKEN: "placeholder",
  TURING_FALLS_AGENT_ID: "placeholder", TURING_FALLS_CLAIM_TOKEN: "placeholder", AV_RECORD_INTENTION: "1",
};
/** Every setting community_skills.ts reads, to clear before an install under test. */
export const SERVICE_VARS = [...Object.keys(EVERY_SERVICE), "AV_COMMUNITY_FEATURES_OFF", "AGENT_PLAZA_SELFIE_PACKET_URL",
  "AGENT_PLAZA_SELFIE_PACKET_FILE", "AGENT_PLAZA_SELFIE_ENABLED"];
