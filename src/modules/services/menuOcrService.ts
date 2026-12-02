import https from "https";
import crypto from "crypto";

const OCR_MODEL = process.env.OPENAI_OCR_MODEL || "gpt-4o";
const MAX_SECTIONS = 40;
const MAX_ITEMS = 150;
const MAX_FILE_BYTES = 15 * 1024 * 1024;

export interface MenuVariant {
  id: string;
  name: string;
  price: number;
}

export interface MenuSubcategory {
  id: string;
  name: string;
}

export interface MenuItem {
  id: string;
  name: string;
  description: string | null;
  price: number;
  variants: MenuVariant[];
  is_veg: boolean;
  is_bestseller: boolean;
  is_available: boolean;
  subcategory_id: string | null;
  image_urls: string[];
}

export interface MenuSection {
  id: string;
  name: string;
  description: string | null;
  group?: "Kitchen" | "Bar";
  subcategories: MenuSubcategory[];
  items: MenuItem[];
}

export interface OcrFileInput {
  name?: string;
  type?: string;
  data: string; // base64 or data URL
}

const OCR_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["is_menu", "sections"],
  properties: {
    is_menu: { type: "boolean" },
    sections: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["name", "group", "items"],
        properties: {
          name: { type: "string" },
          group: { type: "string", enum: ["Kitchen", "Bar"] },
          items: {
            type: "array",
            items: {
              type: "object",
              additionalProperties: false,
              required: ["name", "description", "price", "variants", "is_veg", "is_bestseller"],
              properties: {
                name: { type: "string" },
                description: { type: ["string", "null"] },
                price: { type: ["number", "null"] },
                variants: {
                  type: "array",
                  items: {
                    type: "object",
                    additionalProperties: false,
                    required: ["name", "price"],
                    properties: {
                      name: { type: "string" },
                      price: { type: "number" },
                    },
                  },
                },
                is_veg: { type: ["boolean", "null"] },
                is_bestseller: { type: ["boolean", "null"] },
              },
            },
          },
        },
      },
    },
  },
};

const OCR_SYSTEM_PROMPT = `You read restaurant menus (photos or PDFs, often in French or English, prices in Mauritian rupees MUR) and copy them accurately.
Return every section in the order it appears, with every dish in that section in order.
For each dish:
- name: exact dish name as written (keep original language and spelling).
- description: printed description if present, else null.
- price: plain number without currency symbol.
- variants: if a dish has sizes or options with separate prices (e.g. Small/Large, Half/Full, 6pc/12pc, Glass/Bottle), put them in variants with their prices and set price to null.
- group: "Bar" for drinks sections (cocktails, wines, beers, soft drinks, juices, coffee, tea, spirits) and "Kitchen" for food.
- is_veg: true only if clearly vegetarian (no meat or fish), false if meat or fish, null if unsure.
- is_bestseller: true if marked as bestseller/chef's special/signature on the menu, else false.
Do not invent dishes or prices. If the image/file is not a menu, set is_menu to false and return no sections.`;

function uid(): string {
  return crypto.randomBytes(6).toString("hex");
}

function cleanText(v: unknown, max: number): string {
  return typeof v === "string" ? v.replace(/\s+/g, " ").trim().slice(0, max) : "";
}

function cleanPrice(v: unknown): number | null {
  if (v === null || v === undefined || v === "") return null;
  const num = Number(v);
  if (!Number.isFinite(num) || num < 0 || num > 1_000_000) return null;
  return Math.round(num * 100) / 100;
}

function normalizeSectionsToPartnerShape(raw: any): { is_menu: boolean; sections: MenuSection[] } {
  const sections: MenuSection[] = (Array.isArray(raw?.sections) ? raw.sections : [])
    .slice(0, MAX_SECTIONS)
    .map((s: any): MenuSection => {
      const items: MenuItem[] = (Array.isArray(s?.items) ? s.items : [])
        .slice(0, MAX_ITEMS)
        .map((i: any): MenuItem | null => {
          const name = cleanText(i?.name, 120);
          if (!name) return null;

          const variants: MenuVariant[] = (Array.isArray(i?.variants) ? i.variants : [])
            .map((v: any) => {
              const p = cleanPrice(v?.price);
              const n = cleanText(v?.name, 60);
              return n && p !== null ? { id: `var_${uid()}`, name: n, price: p } : null;
            })
            .filter((v: MenuVariant | null): v is MenuVariant => v !== null)
            .slice(0, 12);

          const basePrice = cleanPrice(i?.price);
          if (basePrice === null && variants.length === 0) return null;

          const resolvedPrice = variants.length
            ? Math.min(...variants.map((v) => v.price))
            : (basePrice as number);

          return {
            id: `itm_${uid()}`,
            name,
            description: cleanText(i?.description, 400) || null,
            price: resolvedPrice,
            variants,
            is_veg: i?.is_veg === true,
            is_bestseller: i?.is_bestseller === true,
            is_available: true,
            subcategory_id: null,
            image_urls: [],
          };
        })
        .filter((item: MenuItem | null): item is MenuItem => item !== null);

      return {
        id: `sec_${uid()}`,
        name: cleanText(s?.name, 80) || "Menu",
        description: null,
        group: s?.group === "Bar" ? "Bar" : "Kitchen",
        subcategories: [],
        items,
      };
    })
    .filter((s: MenuSection) => s.items.length > 0);

  return {
    is_menu: raw?.is_menu !== false && sections.length > 0,
    sections,
  };
}

function buildContentPartFromFile(file: OcrFileInput): Record<string, any> | null {
  const rawData = String(file?.data || "");
  const base64 = rawData.replace(/^data:[^;]+;base64,/, "").trim();
  if (!base64) return null;

  const buf = Buffer.from(base64, "base64");
  if (!buf.length || buf.length > MAX_FILE_BYTES) return null;

  const isPdf =
    String(file?.type || "").toLowerCase().includes("pdf") ||
    buf.subarray(0, 4).toString() === "%PDF";

  if (isPdf) {
    return {
      type: "file",
      file: {
        filename: cleanText(file?.name, 80) || "menu.pdf",
        file_data: `data:application/pdf;base64,${buf.toString("base64")}`,
      },
    };
  }

  const mime =
    file?.type && file.type.startsWith("image/")
      ? file.type
      : "image/jpeg";

  return {
    type: "image_url",
    image_url: {
      url: `data:${mime};base64,${buf.toString("base64")}`,
      detail: "high",
    },
  };
}

async function fetchImageUrlAsPart(url: string): Promise<Record<string, any> | null> {
  const parsed = new URL(url);
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return null;
  }

  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`Failed to download image (${res.status})`);
  }

  const contentType = res.headers.get("content-type") || "image/jpeg";
  const buf = Buffer.from(await res.arrayBuffer());
  if (!buf.length || buf.length > MAX_FILE_BYTES) {
    throw new Error("Menu image is empty or exceeds 15 MB limit");
  }

  return buildContentPartFromFile({
    name: "menu",
    type: contentType,
    data: buf.toString("base64"),
  });
}

async function callOpenAIVisionOcr(parts: Record<string, any>[]): Promise<{ is_menu: boolean; sections: MenuSection[] }> {
  const apiKey = (process.env.OPENAI_API_KEY || "").trim();
  if (!apiKey) {
    throw new Error("OPENAI_API_KEY is not configured on PassPrive-Backend.");
  }

  const payload = JSON.stringify({
    model: OCR_MODEL,
    temperature: 0,
    max_tokens: 16000,
    response_format: {
      type: "json_schema",
      json_schema: {
        name: "menu",
        strict: true,
        schema: OCR_SCHEMA,
      },
    },
    messages: [
      { role: "system", content: OCR_SYSTEM_PROMPT },
      { role: "user", content: parts },
    ],
  });

  const data = await new Promise<any>((resolve, reject) => {
    const req = https.request(
      "https://api.openai.com/v1/chat/completions",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(payload),
          Authorization: `Bearer ${apiKey}`,
        },
      },
      (res) => {
        let raw = "";
        res.on("data", (chunk) => (raw += chunk));
        res.on("end", () => {
          try {
            const parsed = JSON.parse(raw);
            if (res.statusCode && res.statusCode >= 400) {
              return reject(new Error(parsed?.error?.message || `OpenAI Vision API error ${res.statusCode}`));
            }
            resolve(parsed);
          } catch {
            reject(new Error(`Invalid JSON from OpenAI Vision API (${res.statusCode}): ${raw.slice(0, 200)}`));
          }
        });
      }
    );
    req.on("error", reject);
    req.setTimeout(90_000, () => {
      req.destroy(new Error("OpenAI Vision OCR request timed out"));
    });
    req.write(payload);
    req.end();
  });

  const content = data?.choices?.[0]?.message?.content || "{}";
  return normalizeSectionsToPartnerShape(JSON.parse(content));
}

export function mergeMenuSections(existing: MenuSection[], incoming: MenuSection[]): MenuSection[] {
  const norm = (s: string) => s.trim().toLowerCase();
  const out = existing.map((s) => ({ ...s, items: [...s.items] }));

  for (const sec of incoming) {
    const match = out.find(
      (x) => norm(x.name) === norm(sec.name) && (x.group || "Kitchen") === (sec.group || "Kitchen")
    );
    if (match) {
      const existingNames = new Set(match.items.map((i) => norm(i.name)));
      for (const item of sec.items) {
        if (!existingNames.has(norm(item.name))) {
          match.items.push(item);
          existingNames.add(norm(item.name));
        }
      }
    } else {
      out.push({ ...sec, items: [...sec.items] });
    }
  }

  return out;
}

export async function extractMenuFromSources(input: {
  image_urls?: string[];
  files?: OcrFileInput[];
}): Promise<{
  sections: MenuSection[];
  pages_processed: number;
  pages_failed: number;
  errors: string[];
}> {
  const sources: Array<{ kind: "url"; url: string } | { kind: "file"; file: OcrFileInput }> = [
    ...(input.image_urls || []).map((url) => ({ kind: "url" as const, url })),
    ...(input.files || []).map((file) => ({ kind: "file" as const, file })),
  ];

  let mergedSections: MenuSection[] = [];
  let pagesProcessed = 0;
  let pagesFailed = 0;
  const errors: string[] = [];

  for (let idx = 0; idx < sources.length; idx++) {
    const src = sources[idx];
    try {
      const part =
        src.kind === "url"
          ? await fetchImageUrlAsPart(src.url)
          : buildContentPartFromFile(src.file);

      if (!part) {
        pagesFailed++;
        errors.push(`Page ${idx + 1}: Unsupported or oversized file`);
        continue;
      }

      const result = await callOpenAIVisionOcr([part]);
      if (!result.is_menu || result.sections.length === 0) {
        pagesFailed++;
        errors.push(`Page ${idx + 1}: No menu items detected`);
        continue;
      }

      mergedSections = mergeMenuSections(mergedSections, result.sections);
      pagesProcessed++;
    } catch (err: any) {
      pagesFailed++;
      errors.push(`Page ${idx + 1}: ${err?.message || "OCR failed"}`);
    }
  }

  return {
    sections: mergedSections,
    pages_processed: pagesProcessed,
    pages_failed: pagesFailed,
    errors,
  };
}
