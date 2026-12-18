/**
 * Directive 007B.2 Stage B — recipes / bill of materials and checkout
 * consumption planning. Domain (demo) parity for the Stage B SQL.
 *
 * A recipe version is immutable once active: edits happen on a new draft,
 * activation supersedes the prior active version, and order snapshots keep
 * the recipe id/version + COGS they were sold under. Quantities are
 * integer milli-base-units; yieldQtyMilli is milli product units produced
 * by one batch of the recipe lines (default 1000 = 1 product unit).
 *
 * Import shape (no runtime cycle): this module imports inventory.ts at
 * runtime and index.ts types only; index.ts imports planConsumption here.
 */
import { assertPaise, type Paise } from "@orbis/money";
import { uid, assertWorkspaceWritable, type LedgerState } from "@orbis/personal";
import {
  assertInventoryRole, findInventoryItem, wacCostPaise,
  uncostedQtyMilliOf, costCoverageBps,
  type BaseUnit, type InventoryItem,
} from "./inventory";
import type { CostingMode, PosProduct, PosState, Role } from "./index";

export type RecipeStatus = "draft" | "active" | "superseded" | "archived";
export interface RecipeLine {
  itemId: string; itemNameSnapshot: string;
  qtyMilli: number; baseUnit: BaseUnit;
}
export interface Recipe {
  id: string; workspaceId: string; productId: string; version: number;
  status: RecipeStatus; yieldQtyMilli: number; lines: RecipeLine[];
  createdBy: string; createdAt: string; activatedAt: string | null;
}
export interface RecipeLineInput { itemId: string; qtyMilli: number; }

const now = () => new Date().toISOString();
function clone<T>(v: T): T { return JSON.parse(JSON.stringify(v)) as T; }
function recipes(pos: PosState): Recipe[] { return (pos.recipes ??= []); }
function audit(ledger: LedgerState, workspaceId: string, actorId: string,
  action: string, entityId: string, detail: string) {
  ledger.audit.push({ id: uid("aud"), workspaceId, actorId, action,
    entityType: "recipe", entityId, detail, createdAt: now() });
}
function findProduct(pos: PosState, workspaceId: string, productId: string): PosProduct {
  const p = pos.products.find((x) => x.id === productId && x.workspaceId === workspaceId);
  if (!p) throw new Error("Product not found in this workspace");
  return p;
}
function findRecipe(pos: PosState, workspaceId: string, recipeId: string): Recipe {
  const r = recipes(pos).find((x) => x.id === recipeId && x.workspaceId === workspaceId);
  if (!r) throw new Error("Recipe not found in this workspace");
  return r;
}
function validateLines(pos: PosState, workspaceId: string, lines: RecipeLineInput[]): RecipeLine[] {
  if (!lines.length) throw new Error("Recipe needs at least one ingredient line");
  const seen = new Set<string>();
  return lines.map((l) => {
    if (seen.has(l.itemId)) throw new Error("Duplicate ingredient line in recipe — combine the quantities");
    seen.add(l.itemId);
    if (!Number.isSafeInteger(l.qtyMilli) || l.qtyMilli <= 0) {
      throw new Error("Recipe line quantity must be a positive integer milli-unit quantity");
    }
    const item = findInventoryItem(pos, workspaceId, l.itemId);
    if (item.archivedAt) throw new Error(`Item ${item.name} is archived`);
    if (item.baseUnit === "pcs" && !item.allowFractionalPieces && l.qtyMilli % 1000 !== 0) {
      throw new Error(`Fractional pieces are not allowed for ${item.name}`);
    }
    return { itemId: item.id, itemNameSnapshot: item.name, qtyMilli: l.qtyMilli, baseUnit: item.baseUnit };
  });
}
function validateYield(yieldQtyMilli: number | undefined): number {
  const y = yieldQtyMilli ?? 1000;
  if (!Number.isSafeInteger(y) || y <= 0) {
    throw new Error("Recipe yield must be a positive integer milli-unit quantity");
  }
  return y;
}

/** New draft; version = max existing version for the product + 1. */
export function createRecipeDraft(pos: PosState, ledger: LedgerState, input: {
  workspaceId: string; productId: string; lines: RecipeLineInput[];
  yieldQtyMilli?: number; actorId: string; role: Role;
}) {
  assertInventoryRole(input.role); assertWorkspaceWritable(ledger, input.workspaceId);
  const nextPos = clone(pos), nextLedger = clone(ledger);
  const product = findProduct(nextPos, input.workspaceId, input.productId);
  if (product.archivedAt) throw new Error(`Product ${product.name} is archived`);
  const lines = validateLines(nextPos, input.workspaceId, input.lines);
  const version = recipes(nextPos)
    .filter((r) => r.workspaceId === input.workspaceId && r.productId === input.productId)
    .reduce((max, r) => Math.max(max, r.version), 0) + 1;
  const recipe: Recipe = {
    id: uid("rcp"), workspaceId: input.workspaceId, productId: input.productId,
    version, status: "draft", yieldQtyMilli: validateYield(input.yieldQtyMilli),
    lines, createdBy: input.actorId, createdAt: now(), activatedAt: null,
  };
  recipes(nextPos).push(recipe);
  audit(nextLedger, input.workspaceId, input.actorId, "pos.recipe_draft_created", recipe.id,
    `${product.name} v${version}`);
  return { pos: nextPos, ledger: nextLedger, recipe };
}

/** Drafts only — active/superseded/archived recipes are immutable. */
export function updateRecipeDraft(pos: PosState, ledger: LedgerState, input: {
  workspaceId: string; recipeId: string; lines?: RecipeLineInput[];
  yieldQtyMilli?: number; actorId: string; role: Role;
}) {
  assertInventoryRole(input.role); assertWorkspaceWritable(ledger, input.workspaceId);
  const nextPos = clone(pos), nextLedger = clone(ledger);
  const recipe = findRecipe(nextPos, input.workspaceId, input.recipeId);
  if (recipe.status !== "draft") {
    throw new Error(`Recipe v${recipe.version} is ${recipe.status} and immutable — create a new draft`);
  }
  if (input.lines) recipe.lines = validateLines(nextPos, input.workspaceId, input.lines);
  if (input.yieldQtyMilli !== undefined) recipe.yieldQtyMilli = validateYield(input.yieldQtyMilli);
  audit(nextLedger, input.workspaceId, input.actorId, "pos.recipe_draft_updated", recipe.id, `v${recipe.version}`);
  return { pos: nextPos, ledger: nextLedger, recipe };
}

/**
 * Activate a draft: supersedes the prior active version and switches the
 * product to recipe costing. Legacy tracked stock must be cut over first
 * (ORB-018) so quantity is never silently dropped.
 */
export function activateRecipe(pos: PosState, ledger: LedgerState, input: {
  workspaceId: string; recipeId: string; actorId: string; role: Role;
}) {
  assertInventoryRole(input.role); assertWorkspaceWritable(ledger, input.workspaceId);
  const nextPos = clone(pos), nextLedger = clone(ledger);
  const recipe = findRecipe(nextPos, input.workspaceId, input.recipeId);
  if (recipe.status !== "draft") {
    throw new Error(`Only a draft recipe can be activated (this one is ${recipe.status})`);
  }
  const product = findProduct(nextPos, input.workspaceId, recipe.productId);
  if (product.archivedAt) throw new Error(`Product ${product.name} is archived`);
  if (product.stockQty !== null) {
    throw new Error(`${product.name} still has legacy tracked stock — run the stock cutover before activating a recipe`);
  }
  validateLines(nextPos, input.workspaceId, recipe.lines); // items may have been archived since drafting
  for (const r of recipes(nextPos)) {
    if (r.workspaceId === input.workspaceId && r.productId === recipe.productId && r.status === "active") {
      r.status = "superseded";
    }
  }
  recipe.status = "active"; recipe.activatedAt = now();
  product.costingMode = "recipe";
  audit(nextLedger, input.workspaceId, input.actorId, "pos.recipe_activated", recipe.id,
    `${product.name} v${recipe.version}`);
  return { pos: nextPos, ledger: nextLedger, recipe };
}

/**
 * Archive a recipe (Stage B closure). Draft/superseded versions are
 * always archivable. Archiving the ACTIVE version is rejected while the
 * product is still sellable in recipe mode (not archived and
 * costingMode "recipe") — archive the product first (or activate a new
 * version, superseding this one), so a sellable product never silently
 * loses its recipe. Once the product is archived (or no longer
 * recipe-costed), its active recipe may be archived.
 */
export function archiveRecipe(pos: PosState, ledger: LedgerState, input: {
  workspaceId: string; recipeId: string; actorId: string; role: Role;
}) {
  assertInventoryRole(input.role); assertWorkspaceWritable(ledger, input.workspaceId);
  const nextPos = clone(pos), nextLedger = clone(ledger);
  const recipe = findRecipe(nextPos, input.workspaceId, input.recipeId);
  if (recipe.status === "archived") throw new Error("Recipe is already archived");
  if (recipe.status === "active") {
    const product = nextPos.products.find(
      (x) => x.id === recipe.productId && x.workspaceId === input.workspaceId);
    if (product && !product.archivedAt && product.costingMode === "recipe") {
      throw new Error(
        `Cannot archive the active recipe for ${product.name} while the product is sellable `
        + "in recipe mode — archive the product first or activate a new recipe version");
    }
  }
  recipe.status = "archived";
  audit(nextLedger, input.workspaceId, input.actorId, "pos.recipe_archived", recipe.id, `v${recipe.version}`);
  return { pos: nextPos, ledger: nextLedger, recipe };
}

export function getActiveRecipe(pos: PosState, workspaceId: string, productId: string): Recipe | null {
  return (pos.recipes ?? []).find((r) => r.workspaceId === workspaceId
    && r.productId === productId && r.status === "active") ?? null;
}

export interface TheoreticalCost {
  /** Known cost of one recipe batch (yieldQtyMilli product units). */
  costPaise: Paise;
  /** Same known cost, named explicitly: uncosted quantity contributes 0. */
  knownCostPaise: Paise;
  /** Round-half-up known cost per single product unit. */
  costPerUnitPaise: Paise;
  knownCostPerUnitPaise: Paise;
  /**
   * Uncosted-pool share of the batch quantity (milli-units summed across
   * ingredient base units — per-line values are authoritative).
   */
  uncostedQtyMilli: number;
  /** Quantity-weighted costed share in bps (10000 = fully costed). */
  costCoverageBps: number | null;
  uncosted: boolean; sufficientStock: boolean;
  lines: { itemId: string; itemName: string; qtyMilli: number;
    costPaise: Paise; knownCostPaise: Paise;
    uncostedQtyMilli: number; costCoverageBps: number | null;
    uncosted: boolean; insufficientStock: boolean }[];
}
/**
 * Theoretical (standard) cost at current WAC. costPaise is the KNOWN
 * cost; each line also exposes its uncosted-pool share (proportional to
 * the pool's share of on-hand, matching out-movement depletion) and
 * coverage, so a partially uncosted ingredient is never presented as
 * exact. When stock is insufficient the average is extrapolated
 * proportionally (round-half-up value × qty / onHand) so menu
 * engineering still works; zero-stock lines are fully uncosted rather
 * than silently free.
 */
export function theoreticalRecipeCost(pos: PosState, recipe: Recipe): TheoreticalCost {
  const lines = recipe.lines.map((l) => {
    const item = findInventoryItem(pos, recipe.workspaceId, l.itemId);
    const insufficientStock = item.onHandMilli < l.qtyMilli;
    let costPaise: Paise;
    if (item.onHandMilli === 0) costPaise = 0;
    else if (!insufficientStock) costPaise = wacCostPaise(item, l.qtyMilli);
    else {
      const num = BigInt(item.valuePaise) * BigInt(l.qtyMilli);
      const den = BigInt(item.onHandMilli);
      costPaise = Number(num / den + ((num % den) * 2n >= den ? 1n : 0n));
    }
    const pool = uncostedQtyMilliOf(item);
    let uncostedQtyMilli: number;
    if (item.onHandMilli === 0) uncostedQtyMilli = l.qtyMilli;
    else if (pool === 0) uncostedQtyMilli = 0;
    else {
      const num = BigInt(pool) * BigInt(l.qtyMilli);
      const den = BigInt(item.onHandMilli);
      uncostedQtyMilli = Math.min(l.qtyMilli,
        Number(num / den + ((num % den) * 2n >= den ? 1n : 0n)));
    }
    return { itemId: item.id, itemName: item.name, qtyMilli: l.qtyMilli,
      costPaise, knownCostPaise: costPaise, uncostedQtyMilli,
      costCoverageBps: costCoverageBps(l.qtyMilli, uncostedQtyMilli),
      uncosted: uncostedQtyMilli > 0, insufficientStock };
  });
  const costPaise = lines.reduce((s, l) => s + l.costPaise, 0);
  const perUnitNum = BigInt(costPaise) * 1000n;
  const perUnitDen = BigInt(recipe.yieldQtyMilli);
  const costPerUnitPaise = Number(perUnitNum / perUnitDen
    + ((perUnitNum % perUnitDen) * 2n >= perUnitDen ? 1n : 0n));
  const totalQtyMilli = lines.reduce((s, l) => s + l.qtyMilli, 0);
  const uncostedQtyMilli = lines.reduce((s, l) => s + l.uncostedQtyMilli, 0);
  return {
    costPaise, knownCostPaise: costPaise,
    costPerUnitPaise, knownCostPerUnitPaise: costPerUnitPaise,
    uncostedQtyMilli,
    costCoverageBps: costCoverageBps(totalQtyMilli, uncostedQtyMilli),
    uncosted: uncostedQtyMilli > 0,
    sufficientStock: lines.every((l) => !l.insufficientStock),
    lines,
  };
}

/** Estimated gross margin at a tax-exclusive selling price. */
export function estimatedRecipeMargin(pos: PosState, recipe: Recipe, pricePaise: Paise) {
  assertPaise(pricePaise, "price");
  if (pricePaise < 0) throw new Error("Price cannot be negative");
  const cost = theoreticalRecipeCost(pos, recipe);
  const grossProfitPaise = pricePaise - cost.costPerUnitPaise;
  const marginBps = pricePaise === 0 ? null
    : Number((BigInt(grossProfitPaise) * 10000n) / BigInt(pricePaise));
  return { pricePaise, costPerUnitPaise: cost.costPerUnitPaise,
    knownCostPerUnitPaise: cost.knownCostPerUnitPaise,
    grossProfitPaise, marginBps, uncosted: cost.uncosted,
    uncostedQtyMilli: cost.uncostedQtyMilli, costCoverageBps: cost.costCoverageBps,
    sufficientStock: cost.sufficientStock };
}

// ---------------------------------------------------------------- checkout planning
export interface ConsumptionDemand {
  item: InventoryItem; qtyMilli: number;
  contributions: { lineIndex: number; qtyMilli: number }[];
}
export interface LineConsumptionPlan {
  costingMode: CostingMode | "legacy";
  recipeId: string | null; recipeVersion: number | null;
  demands: { itemId: string; qtyMilli: number }[];
}
export interface ConsumptionPlan {
  demand: ConsumptionDemand[]; lines: LineConsumptionPlan[];
}

/**
 * Aggregate inventory demand across the whole cart BEFORE anything posts
 * (Fixture B): shared ingredients are summed, availability is validated
 * against the aggregate, and any shortfall rejects the entire checkout.
 * Recipe demand per line = lineQtyMilli × orderQty × 1000 / yieldQtyMilli
 * and must be an exact integer milli quantity, else the sale is rejected
 * deterministically (adjust yield/quantities or order quantity).
 */
export function planConsumption(
  pos: PosState, workspaceId: string,
  lines: { product: PosProduct; quantity: number }[],
): ConsumptionPlan {
  const demandByItem = new Map<string, ConsumptionDemand>();
  const addDemand = (lineIndex: number, item: InventoryItem, qtyMilli: number) => {
    if (!Number.isSafeInteger(qtyMilli) || qtyMilli <= 0) throw new Error("Consumption quantity overflow");
    if (item.baseUnit === "pcs" && !item.allowFractionalPieces && qtyMilli % 1000 !== 0) {
      throw new Error(`Fractional pieces are not allowed for ${item.name}`);
    }
    const existing = demandByItem.get(item.id);
    if (existing) {
      existing.qtyMilli += qtyMilli;
      const c = existing.contributions.find((x) => x.lineIndex === lineIndex);
      if (c) c.qtyMilli += qtyMilli;
      else existing.contributions.push({ lineIndex, qtyMilli });
    } else {
      demandByItem.set(item.id, { item, qtyMilli, contributions: [{ lineIndex, qtyMilli }] });
    }
  };
  const linePlans: LineConsumptionPlan[] = lines.map(({ product, quantity }, lineIndex) => {
    const mode: CostingMode | "legacy" = product.costingMode
      ?? (product.inventoryItemId ? "direct" : product.stockQty !== null ? "legacy" : "untracked");
    if ((mode === "direct" || mode === "recipe") && product.stockQty !== null) {
      throw new Error(`${product.name} still has legacy tracked stock — run the stock cutover first`);
    }
    if (mode === "legacy" || mode === "untracked") {
      return { costingMode: mode, recipeId: null, recipeVersion: null, demands: [] };
    }
    if (mode === "direct") {
      if (!product.inventoryItemId) {
        throw new Error(`${product.name} is direct-costed but has no linked inventory item`);
      }
      const item = findInventoryItem(pos, workspaceId, product.inventoryItemId);
      if (item.archivedAt) throw new Error(`Inventory item ${item.name} is archived`);
      const qtyMilli = quantity * 1000;
      addDemand(lineIndex, item, qtyMilli);
      return { costingMode: mode, recipeId: null, recipeVersion: null,
        demands: [{ itemId: item.id, qtyMilli }] };
    }
    const recipe = getActiveRecipe(pos, workspaceId, product.id);
    if (!recipe) throw new Error(`No active recipe for ${product.name} — checkout blocked`);
    const demands = recipe.lines.map((l) => {
      const item = findInventoryItem(pos, workspaceId, l.itemId);
      if (item.archivedAt) throw new Error(`Inventory item ${item.name} is archived`);
      const numerator = BigInt(l.qtyMilli) * BigInt(quantity) * 1000n;
      const denominator = BigInt(recipe.yieldQtyMilli);
      if (numerator % denominator !== 0n) {
        throw new Error(
          `Recipe quantity for ${item.name} in ${product.name} does not divide exactly `
          + `for quantity ${quantity} (yield ${recipe.yieldQtyMilli}) — adjust the recipe yield/quantities`);
      }
      const qtyMilli = Number(numerator / denominator);
      addDemand(lineIndex, item, qtyMilli);
      return { itemId: item.id, qtyMilli };
    });
    return { costingMode: mode, recipeId: recipe.id, recipeVersion: recipe.version, demands };
  });
  const demand = [...demandByItem.values()];
  for (const d of demand) {
    if (d.qtyMilli > d.item.onHandMilli) {
      throw new Error(
        `Insufficient stock for ${d.item.name}: need ${d.qtyMilli} milli-${d.item.baseUnit}, `
        + `have ${d.item.onHandMilli} (negative inventory is not permitted)`);
    }
  }
  return { demand, lines: linePlans };
}
