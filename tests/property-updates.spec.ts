import { test, expect, type Page } from "@playwright/test";
import { randomBytes, randomUUID } from "node:crypto";
import { database } from "../src/lib/cms/db";
import { defaultProjects } from "../src/lib/cms/development-data";
import { listingSchema } from "../src/lib/cms/validation";
import sharp from "sharp";
import { MAX_LISTING_PHOTOS, MAX_SOURCE_PHOTO_BYTES, MAX_UPLOAD_PHOTO_BYTES, MAX_PHOTO_EDGE } from "../src/lib/cms/limits";

const origin = "http://127.0.0.1:3012";
const headers = { Origin: origin };
const listingId = randomUUID();
const draftId = randomUUID();
const soldId = randomUUID();
const email = "showing-test@example.test";
const tomorrow = new Date(Date.now() + 2 * 86400000).toISOString().slice(0, 10);
const listing = { address: "200 Showing Test Lane", title: "Old custom title", city: "Bakersfield", state: "CA", zip: "93301", price: 500000, beds: 3, baths: 2, sqft: 1800, propertyType: "House", description: "A local property for showing request tests.", status: "published", availability: "For sale", featured: false, photos: [] };
async function login(page: Page) {
  // Reset only the disposable database's allowance for independent test logins.
  await database().query('DELETE FROM "rateLimit"');
  await page.goto("/admin/login");
  await page.getByLabel("Email", { exact: true }).fill(process.env.ADMIN_BOOTSTRAP_EMAIL!);
  await page.getByLabel("Password", { exact: true }).fill(process.env.ADMIN_BOOTSTRAP_PASSWORD!);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page).toHaveURL(/\/admin$/);
}
test.beforeAll(async () => {
  for (const [id, changes] of [[listingId, {}], [draftId, { status: "draft" }], [soldId, { availability: "Sold" }]] as const)
    await database().query("INSERT INTO mellon_listings (id, data) VALUES ($1,$2)", [id, JSON.stringify({ ...listing, ...changes })]);
  await database().query("DELETE FROM mellon_showing_requests WHERE data->>'email'=$1", [email]);
  await database().query("DELETE FROM mellon_showing_usage");
});
test.afterAll(async () => {
  await database().query("DELETE FROM mellon_listings WHERE id=ANY($1::uuid[])", [[listingId, draftId, soldId]]);
  await database().query("DELETE FROM mellon_showing_requests WHERE data->>'email'=$1", [email]);
  await database().query("DELETE FROM mellon_showing_usage");
  await database().end();
});

test("address titles and optional property details preserve older listings", async ({ page }) => {
  const result = listingSchema.parse({ ...listing, status: "draft", title: undefined });
  expect(result).toMatchObject({ title: listing.address, lotSize: null, pool: null, spa: null });
  expect(listingSchema.safeParse({ ...listing, status: "draft", lotSize: -1 }).success).toBe(false);
  await page.goto(`/listings/${listingId}`);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(listing.address);
  await expect(page.getByText("Pool: No")).toHaveCount(0);
  await expect(page.getByRole("link", { name: "Schedule a Showing" })).toBeVisible();
  await page.goto(`/listings/${soldId}`);
  await expect(page.getByRole("link", { name: "Schedule a Showing" })).toHaveCount(0);
});

test("an existing 50-photo listing can publish 100 photos in a new order", async ({ page, request }) => {
  await login(page);
  const buffer = await sharp({ create: { width: 16, height: 16, channels: 3, background: "#073f35" } }).png().toBuffer();
  const files = Array.from({ length: 50 }, (_, index) => ({ name: `photo-${index + 1}.png`, mimeType: "image/png", buffer }));
  const originalIds = Array.from({ length: 50 }, () => randomUUID());
  const uploadedIds: string[] = [];
  const createdId = randomUUID();
  const address = "100 Photo Test Lane";
  page.on("response", async response => {
    if (response.url().endsWith("/api/admin/photos") && response.status() === 201) uploadedIds.push((await response.json()).id);
  });
  try {
    await database().query("INSERT INTO mellon_photos (id, bytes, uploaded_by) SELECT unnest($1::uuid[]), $2, 'previous-admin'", [originalIds, await sharp(buffer).webp().toBuffer()]);
    const data = { ...listing, address, status: "draft", photos: originalIds };
    await database().query("INSERT INTO mellon_listings (id, data) VALUES ($1,$2)", [createdId, JSON.stringify(data)]);
    await page.goto(`/admin/listings/${createdId}`);
    const uploadAlert = page.getByRole("region", { name: "Property photos" }).getByRole("alert");
    await page.getByLabel("Add photos").setInputFiles([...files, files[0]]);
    await expect(uploadAlert).toContainText("Use up to 100 photos per listing.");
    const broken = { name: "broken.jpg", mimeType: "image/jpeg", buffer: Buffer.from("unreadable") };
    await page.getByLabel("Add photos").setInputFiles([...files.slice(0, 4), broken, files[4]]);
    await expect(page.getByRole("status")).toHaveText("55/100 photos");
    await expect(uploadAlert).toContainText("broken.jpg");
    await page.getByLabel("Add photos").setInputFiles(files.slice(5));
    await expect(page.getByRole("status")).toHaveText("100/100 photos", { timeout: 45000 });
    await expect(page.getByLabel("Add photos")).toBeDisabled();
    expect(uploadedIds).toHaveLength(50);
    const editorPhoto = (n: number) => page.getByAltText(`Listing photo ${n}`, { exact: true });
    await editorPhoto(4).dragTo(editorPhoto(2));
    await expect(editorPhoto(2)).toHaveAttribute("src", `/api/photos/${originalIds[3]}`);
    await page.getByRole("button", { name: "Move photo 2 earlier", exact: true }).press("Enter");
    const ordered = [originalIds[3], ...originalIds.filter(id => id !== originalIds[3]), ...uploadedIds];
    await page.getByLabel("Publication status").selectOption("published");
    await page.getByRole("button", { name: "Save listing" }).click();
    await expect(page.getByRole("status").filter({ hasText: "Published." })).toBeVisible();
    expect((await database().query("SELECT data FROM mellon_listings WHERE id=$1", [createdId])).rows[0].data.photos).toEqual(ordered);
    await page.reload();
    await expect(editorPhoto(1)).toHaveAttribute("src", `/api/photos/${ordered[0]}`);
    const overflow = await page.request.post("/api/admin/listings", { headers, data: { ...data, photos: [...ordered, randomUUID()] } });
    expect(overflow.status()).toBe(400);
    await page.goto("/listings");
    await page.getByRole("heading", { name: address }).click();
    const preview = page.getByRole("dialog", { name: address });
    await expect(preview.getByRole("img")).toHaveAttribute("src", `/api/photos/${ordered[0]}`);
    await preview.getByRole("button", { name: "Previous property photo" }).click();
    await expect(preview.getByRole("img")).toHaveAttribute("src", `/api/photos/${ordered[99]}`);
    await preview.getByRole("link", { name: "View all 100 property photos" }).click();
    await expect(page).toHaveURL(new RegExp(`/listings/${createdId}#photos$`));
    const gallery = page.getByRole("region", { name: "Property photos" });
    await expect(gallery).toBeInViewport();
    expect(await gallery.getByRole("img").evaluateAll(images => images.map(img => img.getAttribute("src")))).toEqual(ordered.map(id => `/api/photos/${id}`));
    expect((await request.get(`/api/photos/${ordered[99]}`)).status()).toBe(200);
  } finally {
    await database().query("DELETE FROM mellon_listings WHERE id=$1", [createdId]);
    await database().query("DELETE FROM mellon_photos WHERE id=ANY($1::uuid[])", [[...originalIds, ...uploadedIds]]);
  }
});

test("20 MB originals are compressed before upload and only optimized, correctly oriented photos are stored", async ({ page }) => {
  await login(page);
  await page.goto("/admin/listings/new");
  const encoded = await sharp(randomBytes(3000 * 2000 * 3), { raw: { width: 3000, height: 2000, channels: 3 } }).png().toBuffer();
  expect(encoded.length).toBeGreaterThan(4.5 * 1024 * 1024);
  expect(encoded.length).toBeLessThan(MAX_SOURCE_PHOTO_BYTES);
  // PNG decoders allow trailing bytes; pad a valid, detailed photo to the exact limit.
  const original = Buffer.concat([encoded, Buffer.alloc(MAX_SOURCE_PHOTO_BYTES - encoded.length)]);
  const uploads: { size: number; type: string; width: number; height: number }[] = [];
  const ids: string[] = [];
  await page.route("**/api/admin/photos", async route => {
    const req = route.request();
    const body = req.postDataBuffer()!;
    expect(body.length).toBeLessThan(3 * 1024 * 1024);
    const form = await new Response(new Uint8Array(body), { headers: { "Content-Type": req.headers()['content-type'] } }).formData();
    const photo = form.get("photo") as File;
    const meta = await sharp(Buffer.from(await photo.arrayBuffer())).metadata();
    uploads.push({ size: photo.size, type: photo.type, width: meta.width!, height: meta.height! });
    await route.continue();
  });
  page.on("response", async response => {
    if (response.url().endsWith("/api/admin/photos") && response.status() === 201) ids.push((await response.json()).id);
  });
  try {
    await page.getByLabel("Add photos").setInputFiles({ name: "oversize.png", mimeType: "image/png", buffer: Buffer.concat([original, Buffer.from([0])]) });
    await expect(page.getByRole("alert").filter({ hasText: "choose a photo up to 20 MB" })).toBeVisible();
    expect(uploads).toHaveLength(0);
    await page.getByLabel("Add photos").setInputFiles({ name: "broken.jpg", mimeType: "image/jpeg", buffer: Buffer.from("not a photo") });
    await expect(page.getByRole("alert").filter({ hasText: "could not be read" })).toBeVisible();
    expect(uploads).toHaveLength(0);
    await page.getByLabel("Add photos").setInputFiles({ name: "large-property.png", mimeType: "image/png", buffer: original });
    await expect(page.getByRole("status")).toHaveText(`1/${MAX_LISTING_PHOTOS} photos`, { timeout: 45000 });
    const portrait = await sharp({ create: { width: 120, height: 80, channels: 3, background: "#f6b8cc" } }).jpeg().withMetadata({ orientation: 6 }).toBuffer();
    await page.getByLabel("Add photos").setInputFiles({ name: "portrait.jpg", mimeType: "image/jpeg", buffer: portrait });
    await expect(page.getByRole("status")).toHaveText(`2/${MAX_LISTING_PHOTOS} photos`);
    expect(uploads).toHaveLength(2);
    expect(uploads[0].size).toBeLessThanOrEqual(MAX_UPLOAD_PHOTO_BYTES);
    expect(uploads[0].type).toBe("image/webp");
    expect(Math.max(uploads[0].width, uploads[0].height)).toBe(MAX_PHOTO_EDGE);
    expect(uploads[1]).toMatchObject({ width: 80, height: 120 });
    expect(ids).toHaveLength(2);
    for (const [index, id] of ids.entries()) {
      const row = (await database().query("SELECT bytes FROM mellon_photos WHERE id=$1", [id])).rows[0];
      expect(row.bytes.length).toBeLessThanOrEqual(MAX_UPLOAD_PHOTO_BYTES);
      const stored = await sharp(row.bytes).metadata();
      expect(stored.format).toBe("webp");
      expect(stored.exif).toBeUndefined();
      expect(stored.orientation).toBeUndefined();
      expect(Math.max(stored.width!, stored.height!)).toBeLessThanOrEqual(MAX_PHOTO_EDGE);
      if (index === 1) expect(stored).toMatchObject({ width: 80, height: 120 });
    }
    // The API independently rejects large bodies and spoofed files without storing them.
    const before = (await database().query("SELECT count(*)::int AS count FROM mellon_photos")).rows[0].count;
    const largeResponse = await page.request.post("/api/admin/photos", { headers, multipart: { photo: { name: "raw.png", mimeType: "image/png", buffer: original } } });
    expect(largeResponse.status()).toBe(413);
    const spoofedResponse = await page.request.post("/api/admin/photos", { headers, multipart: { photo: { name: "fake.jpg", mimeType: "image/jpeg", buffer: Buffer.from("not a photo") } } });
    expect(spoofedResponse.status()).toBe(400);
    expect((await database().query("SELECT count(*)::int AS count FROM mellon_photos")).rows[0].count).toBe(before);
  } finally {
    await database().query("DELETE FROM mellon_photos WHERE id=ANY($1::uuid[])", [ids]);
  }
});

test("showing form saves contact details and preferred time in private inbox", async ({ page, request }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`/listings/${listingId}#schedule-showing`);
  await page.getByLabel("Your name").fill("Showing Test Visitor");
  await page.getByLabel("Email", { exact: true }).fill(email);
  await page.getByLabel("Phone", { exact: true }).fill("6615550100");
  await page.getByLabel("Preferred date").fill(tomorrow);
  await page.getByLabel("Preferred time (Pacific)").fill("14:30");
  await page.getByLabel("Anything you’d like Ian to know? (optional)").fill("Interested in the backyard and pool.");
  await page.getByRole("checkbox").check();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: ".cms-test/showing-mobile.png", fullPage: true });
  await page.getByRole("button", { name: "Request showing" }).click();
  await expect(page.getByRole("status")).toContainText("Ian will contact you to confirm");
  const { rows } = await database().query("SELECT data,email_status FROM mellon_showing_requests WHERE data->>'email'=$1", [email]);
  expect(rows).toHaveLength(1);
  expect(rows[0].data).toMatchObject({ date: tomorrow, time: "14:30", email, consent: true, listingId });
  expect(rows[0].email_status).toBe("unconfigured");
  const { address, consentText, ...retry } = rows[0].data;
  expect(address).toContain(listing.address); expect(consentText).toContain("contact me");
  expect((await request.post("/api/showings", { headers, data: retry })).status()).toBe(200);
  expect((await database().query("SELECT id FROM mellon_showing_requests WHERE data->>'email'=$1", [email])).rowCount).toBe(1);
  expect((await request.post("/api/showings", { headers, data: { ...retry, notes: "Changed" } })).status()).toBe(409);
  await page.goto("/admin/showings");
  await expect(page).toHaveURL(/\/admin\/login$/);
  await login(page);
  await page.getByRole("link", { name: "Showing requests", exact: true }).click();
  await expect(page.getByText("Showing Test Visitor")).toBeVisible();
  await expect(page.getByText("SMTP.com not configured; follow up from this inbox", { exact: false }).first()).toBeVisible();
});

test("showing API rejects invalid, cross-origin, unavailable and excessive requests", async ({ request }) => {
  const data = { requestId: randomUUID(), listingId, name: "API Test", email, phone: "6615550100", date: tomorrow, time: "15:00", notes: "", consent: true, website: "" };
  expect((await request.post("/api/showings", { headers: { Origin: "https://other.example" }, data })).status()).toBe(403);
  for (const changes of [{ consent: false }, { date: "2020-01-01" }, { time: "25:00" }, { website: "spam" }, { email: "bad" }, { date: "2026-02-30" }])
    expect((await request.post("/api/showings", { headers, data: { ...data, ...changes } })).status()).toBe(400);
  for (const id of [draftId, soldId, randomUUID()])
    expect((await request.post("/api/showings", { headers, data: { ...data, listingId: id } })).status()).toBe(404);
  expect((await request.post("/api/showings", { headers, data: { ...data, notes: "a".repeat(9000) } })).status()).toBe(413);
  const statuses = [];
  for (let i = 0; i < 4; i++) statuses.push((await request.post("/api/showings", { headers, data: { ...data, requestId: randomUUID() } })).status());
  expect(statuses).toContain(200); expect(statuses).toContain(429);
});

test("pipeline edits persist publicly with descriptions, counts, empty stages and conflict checks", async ({ page, request }) => {
  const old = (await database().query("SELECT * FROM mellon_content WHERE key='development'")).rows[0];
  try {
    await database().query("DELETE FROM mellon_content WHERE key='development'");
    expect((await request.put("/api/admin/development", { headers, data: { projects: [], revision: 0 } })).status()).toBe(401);
    await login(page);
    await page.getByRole("link", { name: "Development pipeline", exact: true }).click();
    await expect(page.getByLabel("Address", { exact: true })).toHaveCount(8);
    await page.getByLabel("Project description").first().fill("Construction update: spacious layouts and private outdoor space. Ask Ian about expected completion.");
    await page.getByRole("button", { name: "Add project", exact: true }).click();
    await page.getByLabel("Address", { exact: true }).last().fill("300 New Project Avenue");
    await page.getByLabel("City", { exact: true }).last().fill("Delano");
    await page.getByLabel("Property type", { exact: true }).last().fill("Fourplex");
    await page.getByLabel("Stage", { exact: true }).last().selectOption("ready");
    await page.getByRole("button", { name: "Save pipeline" }).click();
    await expect(page.getByRole("status")).toContainText("Pipeline saved");
    await page.reload();
    await expect(page.getByLabel("Address", { exact: true }).last()).toHaveValue("300 New Project Avenue");
    const home = await (await request.get("/")).text();
    expect(home).toContain("Construction update: spacious layouts"); expect(home).toContain("300 New Project Avenue");
    expect((await page.request.put("/api/admin/development", { headers, data: { projects: defaultProjects, revision: 0 } })).status()).toBe(409);
    expect((await page.request.put("/api/admin/development", { headers: { Origin: "https://other.example" }, data: { projects: [], revision: 1 } })).status()).toBe(403);
    await page.setViewportSize({ width: 390, height: 844 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.screenshot({ path: ".cms-test/pipeline-editor-mobile.png", fullPage: true });
    page.once("dialog", dialog => dialog.accept());
    await page.getByRole("button", { name: "Remove project 9", exact: true }).click();
    await page.getByRole("button", { name: "Save pipeline" }).click();
    await expect(page.getByRole("status")).toContainText("Pipeline saved");
    expect(await (await request.get("/")).text()).not.toContain("300 New Project Avenue");
    await page.goto("/");
    await page.locator("#development").scrollIntoViewIfNeeded();
    await expect(page.getByText("Construction update: spacious layouts", { exact: false })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.screenshot({ path: ".cms-test/pipeline-public-mobile.png", fullPage: true });
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.screenshot({ path: ".cms-test/pipeline-public-desktop.png", fullPage: true });
    expect((await page.request.put("/api/admin/development", { headers, data: { projects: [], revision: 2 } })).status()).toBe(200);
    expect(await (await request.get("/")).text()).toContain("No projects at this stage");
  } finally {
    await database().query("DELETE FROM mellon_content WHERE key='development'");
    if (old) await database().query("INSERT INTO mellon_content (key, data, revision) VALUES ('development',$1,$2)", [JSON.stringify(old.data), old.revision]);
  }
});
