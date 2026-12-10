import { expect, test } from "@playwright/test";

// FakeHarness replays, in order: diagnostic question 1; placement with the skill map and
// question 2; then a plain answer turn with question 3.
test("create a course, get placed on the skill map, answer into a new cell", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "What do you want to master?" })).toBeVisible();
  await expect(page.getByText("No courses yet.")).toBeVisible();

  await page.getByLabel("Topic").fill("SQL window functions");
  await page.getByRole("button", { name: "Start diagnostic" }).click();
  await expect(page).toHaveURL(/\/s\/[^/]+$/);

  const questions = page.getByRole("region", { name: "Question cell" });
  const answer = page.getByLabel("Your turn");
  const submit = page.getByRole("button", { name: "Submit answer" });

  // First turn: diagnostic question, no map yet.
  await expect(questions).toHaveCount(1);
  await expect(questions.first()).toContainText("Diagnostic 1/5");
  await expect(
    page.getByText("The skill map appears after the diagnostic places you."),
  ).toBeVisible();
  await expect(answer).toBeEnabled();

  // Answer → the placement turn draws the skill map and asks the next question.
  await answer.fill("Both sum per region, but B keeps every row.");
  await submit.click();
  await expect(questions.first()).toContainText("You answered");
  const rail = page.getByRole("navigation", { name: "Chapters" });
  await expect(rail).toContainText("Chapters · 13%");
  await expect(rail).toContainText("ORDER BY inside OVER (running totals)");
  await expect(questions).toHaveCount(2);
  await expect(answer).toBeEnabled();

  // Another answer → a new cell.
  await answer.fill("I don't know");
  await page.keyboard.press("ControlOrMeta+Enter");
  await expect(questions).toHaveCount(3);
  await expect(questions.nth(2)).toContainText("Diagnostic 3/5");
  await expect(questions.nth(1)).toContainText("I don't know");
  await expect(answer).toBeEnabled();

  // Same session in Chat view, with the map in the side panel.
  await page.getByRole("link", { name: "Chat view" }).click();
  await expect(page).toHaveURL(/\?view=chat$/);
  await expect(page.getByRole("region", { name: "Skill map" })).toContainText("13%");
  await expect(page.getByRole("list", { name: "Conversation" })).toContainText("I don't know");

  // History survives a reload, and the course is listed in the Library.
  await page.reload();
  await expect(page.getByRole("list", { name: "Conversation" })).toContainText("Diagnostic 3/5");
  await page.getByRole("link", { name: "Library" }).click();
  await expect(page.locator(".course-card")).toContainText("SQL window functions");
  await expect(page.locator(".course-card")).toContainText("13%");
});
