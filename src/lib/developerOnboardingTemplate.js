// src/lib/developerOnboardingTemplate.js — SDLC P8-R24.
//
// Checklist template for a software developer who joins a project. Each item is
// { stage, category, title }; stages and categories are the existing onboarding
// values (OnboardingTask.stage, enum OnboardingTaskCategory) so the dashboard and
// the Onboarding Portal render these tasks without any change. The starter task
// itself is a PM task; the checklist item below points the new developer to it.
export const DEVELOPER_TEMPLATE = "software_developer";

export const DEVELOPER_TEMPLATE_TASKS = Object.freeze([
  { stage: "pre_boarding", category: "IT_ACCESS_SETUP", title: "Create ERP and TruGit accounts" },
  { stage: "pre_boarding", category: "IT_ACCESS_SETUP", title: "Grant repository access for the project" },
  { stage: "first_week", category: "ORIENTATION_TRAINING", title: "Read the project methodology and Definition of Done" },
  { stage: "first_week", category: "ORIENTATION_TRAINING", title: "Set up the development environment" },
  { stage: "first_week", category: "TEAM_INTRODUCTION", title: "Meet your mentor" },
  { stage: "first_week", category: "ORIENTATION_TRAINING", title: "Complete your starter task" },
  { stage: "equipment", category: "WORKSPACE_EQUIPMENT", title: "Issue laptop" },
  { stage: "equipment", category: "IT_ACCESS_SETUP", title: "Grant CI/CD & VPN access" },
]);

/** Same tasks as stage → titles, the shape the onboarding dashboard seeds use. */
export const DEVELOPER_TEMPLATE_SEEDS = Object.freeze(
  DEVELOPER_TEMPLATE_TASKS.reduce((acc, t) => {
    (acc[t.stage] ||= []).push(t.title);
    return acc;
  }, {})
);
