import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { installStubs, fakeEffect, registerUuid, setSetting } from "./stubs.mjs";

installStubs();

const { isExpired } = await import("../scripts/rules/expire-effects.mjs");
const { formatBonus, shouldOfferBonus } = await import("../scripts/rules/roll-to-bonus.mjs");
const { nameFromItem, resolveSourceItem, sourceOriginFor } = await import("../scripts/rules/source-named-effects.mjs");
const { isRunning } = await import("../scripts/rules/effects-panel.mjs");
const { appliesToCasterOnly, effectsToApply } = await import("../scripts/rules/self-effects.mjs");

const MODULE_ID = "tricky-homebrew-rules";

describe("isExpired", () => {
  // Durations as Foundry 14.369 prepares them, read off live effects: `value`, `units`, `expiry` and
  // `expired` are stored; `seconds` and `remaining` are derived, and Infinity when `value` is null.

  /** dnd5e 6 Shield, "until the start of your next turn". */
  const shield = expired => ({
    isTemporary: true,
    duration: { value: null, units: "rounds", expiry: "sourceStart", expired, seconds: Infinity, remaining: Infinity }
  });

  test("an expiry-only effect core has expired is expired", () => {
    // The shape the countdown check missed: Shield stayed on the caster after its turn came round.
    assert.equal(isExpired(fakeEffect(shield(true))), true);
  });

  test("the same effect before its expiry event is not", () => {
    assert.equal(isExpired(fakeEffect(shield(false))), false);
  });

  test("a one-round effect core has expired is expired", () => {
    assert.equal(isExpired(fakeEffect({
      isTemporary: true,
      duration: { value: 1, units: "rounds", expiry: "turnStart", expired: true, seconds: 6, remaining: 0 }
    })), true);
  });

  test("an effect with no duration is never expired, whatever it stores", () => {
    // Not temporary, so core never tracks it and its derived `expired` is forced false.
    assert.equal(isExpired(fakeEffect({
      isTemporary: false,
      _source: { duration: { value: null, units: "seconds", expiry: null, expired: true } },
      duration: { value: null, units: "seconds", expiry: null, expired: false, seconds: Infinity, remaining: Infinity }
    })), false);
  });

  test("a timed effect with time left after the clock went back is not expired", () => {
    // Stored true from before the rewind; `_prepareDuration` sets the derived value false again.
    assert.equal(isExpired(fakeEffect({
      isTemporary: true,
      _source: { duration: { value: 60, units: "seconds", expiry: "turnStart", expired: true } },
      duration: { value: 60, units: "seconds", expiry: "turnStart", expired: false, seconds: 60, remaining: 30 }
    })), false);
  });

  test("an effect core has not stored as expired is left alone", () => {
    assert.equal(isExpired(fakeEffect({
      isTemporary: true,
      _source: { duration: { value: null, units: "rounds", expiry: "sourceStart", expired: false } },
      duration: { value: null, units: "rounds", expiry: "sourceStart", expired: true, seconds: Infinity, remaining: Infinity }
    })), false);
  });

  test("a disabled effect is never expired by this rule", () => {
    assert.equal(isExpired(fakeEffect({ ...shield(true), disabled: true })), false);
  });

  test("nothing at all does not throw", () => {
    assert.equal(isExpired(null), false);
    assert.equal(isExpired(fakeEffect()), false);
  });
});

describe("formatBonus", () => {
  test("a positive bonus is added with spaces around the sign", () => {
    // dnd5e bonus fields are formula strings and ADD concatenates them, so writing a bare 4 onto an
    // existing 1d4 produces 1d44. The spacing is what keeps it arithmetic.
    assert.equal(formatBonus(4), " + 4");
    assert.equal(formatBonus(0), " + 0");
  });

  test("a negative bonus subtracts rather than adding a minus", () => {
    assert.equal(formatBonus(-2), " - 2");
    assert.equal(formatBonus(-10), " - 10");
  });

  test("concatenating onto an existing formula stays valid", () => {
    assert.equal(`1d4${formatBonus(3)}`, "1d4 + 3");
    assert.equal(`1d4${formatBonus(-3)}`, "1d4 - 3");
  });
});

describe("shouldOfferBonus", () => {
  /**
   * A chat card as dnd5e 5.x writes it: the roll type and item type under `flags.dnd5e`, and core's
   * "base" as the message type.
   *
   * @param {string|null} rollType  `flags.dnd5e.roll.type`.
   * @param {string|null} itemType  `flags.dnd5e.item.type`.
   * @returns {object}
   */
  function card(rollType, itemType) {
    const flags = { dnd5e: { roll: rollType ? { type: rollType } : undefined, item: itemType ? { type: itemType } : undefined } };
    return { type: "base", getFlag: (scope, key) => flags[scope]?.[key] };
  }

  /**
   * The same card as dnd5e 6 writes it: no `flags.dnd5e` at all, the roll type as the message's own
   * `type` and the item under `system.item`. Read off a live Bardic Inspiration card on 6.0.4.
   *
   * @param {string} rollType  Message `type`.
   * @param {string|null} itemType  `system.item.type`.
   * @returns {object}
   */
  function card6(rollType, itemType) {
    return {
      type: rollType,
      system: itemType ? { item: { type: itemType } } : {},
      getFlag: () => undefined,
      getAssociatedItem: () => (itemType ? { type: itemType } : null)
    };
  }

  test("a feature's utility roll is offered", () => {
    // The case the rule exists for: Bardic Inspiration and friends roll as "generic" from a feat.
    // If this ever fails the exclusions below have eaten the feature rather than trimmed it.
    assert.equal(shouldOfferBonus(card("generic", "feat")), true);
    assert.equal(shouldOfferBonus(card("generic", "spell")), true);
  });

  test("attack and damage rolls are refused whatever produced them", () => {
    // Both were offered before: a spell's damage roll passed every check under the default scope,
    // and both passed under "Every roll", which returned true before reading the roll type at all.
    assert.equal(shouldOfferBonus(card("attack", "spell")), false);
    assert.equal(shouldOfferBonus(card("damage", "spell")), false);
    assert.equal(shouldOfferBonus(card("damage", "feat")), false);
    assert.equal(shouldOfferBonus(card("damage", "weapon")), false);
  });

  test("a healing roll keeps the button", () => {
    // A heal activity rolls through the damage machinery but overrides the flag to "healing" before
    // the message is made, so excluding damage does not take healing with it. Read off a live
    // Second Wind card on dnd5e 5.3.3, not off the exclusion list.
    assert.equal(shouldOfferBonus(card("healing", "feat")), true);
    assert.equal(shouldOfferBonus(card("healing", "spell")), true);
  });

  test("a bare check or save has no item and is refused", () => {
    assert.equal(shouldOfferBonus(card("generic", null)), false);
    assert.equal(shouldOfferBonus(card(null, null)), false);
  });

  test("scope widens which items qualify, and never which roll types do", () => {
    const restore = setSetting("rollToBonusScope", "allItems");
    assert.equal(shouldOfferBonus(card("generic", "weapon")), true);
    assert.equal(shouldOfferBonus(card("damage", "weapon")), false);
    restore();

    // "Every roll" still means every roll that could be a bonus. It skips the item check, not the
    // roll type check.
    const restoreAll = setSetting("rollToBonusScope", "everything");
    assert.equal(shouldOfferBonus(card("generic", null)), true);
    assert.equal(shouldOfferBonus(card("attack", "weapon")), false);
    assert.equal(shouldOfferBonus(card("damage", "weapon")), false);
    restoreAll();
  });

  test("the default scope keeps the button on features and spells only", () => {
    assert.equal(shouldOfferBonus(card("generic", "weapon")), false);
    assert.equal(shouldOfferBonus(card("generic", "consumable")), false);
  });

  test("dnd5e 6 typed messages get the same answers without any flag", () => {
    // 6.0.4 deletes `flags.dnd5e.roll` in migration and makes the roll type the message type. Before
    // the type fallback, an attack card on 6 passed the exclusion because the flag read undefined.
    assert.equal(shouldOfferBonus(card6("generic", "feat")), true);
    assert.equal(shouldOfferBonus(card6("healing", "spell")), true);
    assert.equal(shouldOfferBonus(card6("attack", "spell")), false);
    assert.equal(shouldOfferBonus(card6("damage", "weapon")), false);
    assert.equal(shouldOfferBonus(card6("check", null)), false);

    const restore = setSetting("rollToBonusScope", "everything");
    assert.equal(shouldOfferBonus(card6("check", null)), true);
    assert.equal(shouldOfferBonus(card6("attack", "weapon")), false);
    restore();
  });
});

describe("nameFromItem", () => {
  const item = (name, effectCount = 1) => ({
    name,
    effects: Array.from({ length: effectCount }, () => ({ type: "base" }))
  });

  test("an effect is named after the item that granted it", () => {
    assert.equal(nameFromItem(fakeEffect({ name: "Effect" }), item("Shield")), "Shield");
  });

  test("an item with several effects keeps each one distinguishable", () => {
    assert.equal(
      nameFromItem(fakeEffect({ name: "Armor" }), item("Draconic Resilience", 2)),
      "Draconic Resilience: Armor"
    );
  });

  test("a name that is already correct is left alone", () => {
    assert.equal(nameFromItem(fakeEffect({ name: "Shield" }), item("Shield")), null);
  });

  test("repeated passes do not stack the prefix", () => {
    // "Draconic Resilience: Draconic Resilience: Armor" was a real thing that happened.
    const doubled = fakeEffect({ name: "Draconic Resilience: Draconic Resilience: Armor" });
    assert.equal(nameFromItem(doubled, item("Draconic Resilience", 2)), "Draconic Resilience: Armor");
  });

  test("an already prefixed name is recomputed to itself", () => {
    const named = fakeEffect({ name: "Draconic Resilience: Armor" });
    assert.equal(nameFromItem(named, item("Draconic Resilience", 2)), null);
  });

  test("an item with no name changes nothing", () => {
    assert.equal(nameFromItem(fakeEffect({ name: "Effect" }), null), null);
    assert.equal(nameFromItem(fakeEffect({ name: "Effect" }), { name: "" }), null);
  });
});

describe("source of a region-applied effect", () => {
  // dnd5e 6's 2024 Aura of Life places a region whose Apply Active Effect behavior gives each ally a
  // fresh "Aura of Life". dnd5e derives `origin` from `system.origin`, taking the behavior before the
  // item, so the effect's origin is the RegionBehavior. Its stored name is empty and its `name` is
  // the type label, and every copy was renamed "Apply Active Effect (5e)". The shape below is the
  // one read off a live effect on dnd5e 6.0.4.
  const BEHAVIOR = "Scene.s.Region.r.RegionBehavior.b";
  const ITEM = "Actor.p.Item.aol";
  const applied = () => fakeEffect({
    name: "Aura of Life",
    origin: BEHAVIOR,
    system: { origin: { activity: `${ITEM}.Activity.a`, actor: null, behavior: BEHAVIOR, effect: null, item: ITEM, message: null } }
  });

  test("a region behavior is not taken for the source item", () => {
    registerUuid(BEHAVIOR, { documentName: "RegionBehavior", name: "Apply Active Effect (5e)" });
    assert.equal(resolveSourceItem(BEHAVIOR), null);
  });

  test("a compendium index entry still resolves by its name", () => {
    // What fromUuidSync returns for an entry whose pack is not loaded: a plain object, no documentName.
    registerUuid("Compendium.dnd5e.spells24.Item.bless", { _id: "bless", name: "Bless" });
    assert.equal(resolveSourceItem("Compendium.dnd5e.spells24.Item.bless")?.name, "Bless");
  });

  test("the item dnd5e recorded is read before the derived origin", () => {
    registerUuid(ITEM, { documentName: "Item", name: "Aura of Life" });
    const effect = applied();
    assert.equal(sourceOriginFor(effect, effect.origin), ITEM);
    assert.equal(resolveSourceItem(sourceOriginFor(effect, effect.origin))?.name, "Aura of Life");
  });

  test("without system.origin, as on dnd5e 5, the plain origin is used", () => {
    const effect = fakeEffect({ name: "Shield", origin: "Actor.p.Item.shield" });
    assert.equal(sourceOriginFor(effect, effect.origin), "Actor.p.Item.shield");
    assert.equal(sourceOriginFor(effect), "Actor.p.Item.shield");
  });
});

describe("isRunning", () => {
  test("anything Foundry calls temporary is running", () => {
    assert.equal(isRunning(fakeEffect({ isTemporary: true })), true);
  });

  test("permanent kit is not", () => {
    assert.equal(isRunning(fakeEffect({ name: "Jack of All Trades" })), false);
  });

  test("an aura copy is as temporary as the aura behind it", () => {
    // A copy carries no duration of its own, so judging it alone would call every one permanent.
    // Aura of Life runs for ten minutes and belongs on the panel; a paladin's Aura of Protection is
    // a class feature and does not.
    registerUuid("spell-aura", fakeEffect({ isTemporary: true }));
    registerUuid("feature-aura", fakeEffect({ isTemporary: false }));

    const fromSpell = fakeEffect({ flags: { [MODULE_ID]: { fromAura: "spell-aura" } } });
    const fromFeature = fakeEffect({ flags: { [MODULE_ID]: { fromAura: "feature-aura" } } });

    assert.equal(isRunning(fromSpell), true);
    assert.equal(isRunning(fromFeature), false);
  });

  test("a copy whose aura has vanished is not running", () => {
    const orphan = fakeEffect({ flags: { [MODULE_ID]: { fromAura: "gone" } } });
    assert.equal(isRunning(orphan), false);
  });

  test("an effect a region behavior applied is running", () => {
    // dnd5e 6's 2024 Aura of Life copies its compendium effect onto each ally in the area with no
    // duration (value null, no expiry, read on 6.0.4), so isTemporary is false and the panel hid it
    // while showing the Concentrating marker beside it.
    const fromRegion = fakeEffect({
      name: "Aura of Life",
      system: { origin: { behavior: "Scene.s.Region.r.RegionBehavior.b", item: "Actor.p.Item.aol" } }
    });
    assert.equal(isRunning(fromRegion), true);
  });
});

describe("appliesToCasterOnly", () => {
  // Every shape below is copied from dnd5e 5.3.3's own packs (packs/_source), not invented: the
  // rule reads four fields and the bug was believing one of them meant more than it does.
  const activity = (type, { range = "self", affects = "", template = "" } = {}) => ({
    type,
    range: { units: range },
    target: { affects: { type: affects }, template: { type: template } }
  });

  const casterOnly = () => setSetting("selfEffectsScope", "casterOnly");
  const emanations = () => setSetting("selfEffectsScope", "emanations");

  test("Shield says both range Self and affects Self", () => {
    const restore = emanations();
    assert.equal(appliesToCasterOnly(activity("utility", { affects: "self" })), true);
    restore();
  });

  test("a self buff that names no target type at all still counts", () => {
    // Blur, Mirror Image and Fire Shield in the 2024 packs leave affects.type empty.
    const restore = emanations();
    assert.equal(appliesToCasterOnly(activity("utility")), true);
    restore();
  });

  test("anything with a range in feet is somebody else's problem", () => {
    const restore = emanations();
    assert.equal(appliesToCasterOnly(activity("utility", { range: "ft", affects: "creature" })), false);
    restore();
  });

  test("Stunning Strike is range Self and still belongs on the enemy", () => {
    // The feature has no range of its own, so dnd5e authored it as Self. It is a save activity
    // affecting a creature, and applying it to the caster stunned the monk.
    const restore = emanations();
    assert.equal(appliesToCasterOnly(activity("save", { affects: "creature" })), false);
    restore();
  });

  test("an activity that resolves against another creature never self-applies", () => {
    // A monster's Grab is a check activity, range Self, naming no target type: without the type
    // test it would grapple the monster itself.
    const restore = emanations();
    for (const type of ["attack", "check", "damage", "save"]) {
      assert.equal(appliesToCasterOnly(activity(type)), false, type);
    }
    restore();
  });

  test("a named target type other than Self is a statement about somebody else", () => {
    const restore = emanations();
    for (const affects of ["creature", "enemy", "ally", "object", "space", "willing"]) {
      assert.equal(appliesToCasterOnly(activity("utility", { affects })), false, affects);
    }
    restore();
  });

  test("a cone centred on the caster points away from them", () => {
    // Burning Hands, Cone of Cold and every breath weapon are range Self with an area.
    const restore = emanations();
    for (const template of ["cone", "line", "cube", "square", "sphere"]) {
      assert.equal(appliesToCasterOnly(activity("utility", { template })), false, template);
    }
    restore();
  });

  test("an emanation is the one area that includes its own origin", () => {
    const restore = emanations();
    assert.equal(appliesToCasterOnly(activity("heal", { template: "radius" })), true);
    restore();
  });

  test("the narrow setting keeps the button on emanations", () => {
    const restore = casterOnly();
    assert.equal(appliesToCasterOnly(activity("heal", { template: "radius" })), false);
    assert.equal(appliesToCasterOnly(activity("utility", { affects: "self" })), true);
    restore();
  });

  test("an emanation aimed at other creatures is still not the caster's", () => {
    // A monster's Fear Aura is a radius affecting enemies; Spirit Guardians halves the speed of
    // creatures in it, not of the cleric.
    const restore = emanations();
    assert.equal(appliesToCasterOnly(activity("utility", { affects: "enemy", template: "radius" })), false);
    restore();
  });

  test("nothing at all does not throw", () => {
    assert.equal(appliesToCasterOnly(null), false);
    assert.equal(appliesToCasterOnly({}), false);
  });
});

describe("effectsToApply", () => {
  const names = async activity => (await effectsToApply(activity)).map(e => e.name);
  const effect = (name, type = "base") => ({ name, type });

  /** dnd5e 6: the level filter is a method returning a promise. */
  const v6 = (identifier, effects) => ({ item: { identifier }, getApplicableEffects: async () => effects });

  test("one effect is applied", async () => {
    assert.deepEqual(await names(v6("shield", [effect("Imperceptible Barrier")])), ["Imperceptible Barrier"]);
  });

  test("a choice of effects is left to the card's button", async () => {
    // One potion gave all ten resistances, and Fire Shield both of its shields.
    assert.deepEqual(await names(v6("potion-of-resistance", [effect("Acid Resistance"), effect("Cold Resistance")])), []);
    assert.deepEqual(await names(v6("fire-shield", [effect("Warm Shield"), effect("Chill Shield")])), []);
  });

  test("an item that gives all its effects at once still does", async () => {
    assert.deepEqual(await names(v6("mirror-image", [effect("A"), effect("B"), effect("C")])), ["A", "B", "C"]);
    assert.deepEqual(await names(v6("monks-focus", [effect("Disengaged"), effect("Dodging")])), ["Disengaged", "Dodging"]);
  });

  test("an enchantment is neither applied nor counted as a choice", async () => {
    assert.deepEqual(await names(v6("x", [effect("Blade", "enchantment")])), []);
    assert.deepEqual(await names(v6("x", [effect("Blade", "enchantment"), effect("Buff")])), ["Buff"]);
  });

  test("before dnd5e 6 the level filter is a getter holding the effects", async () => {
    // Branding Smite lists eight effects, one per level; the getter returns the one for this cast.
    const smite = {
      item: { identifier: "branding-smite" },
      effects: [{ effect: effect("2nd Level") }, { effect: effect("3rd Level") }],
      applicableEffects: [effect("3rd Level")]
    };
    assert.deepEqual(await names(smite), ["3rd Level"]);
  });

  test("an activity with no effects applies nothing", async () => {
    // dnd5e returns null from both when the activity type has no effects field.
    assert.deepEqual(await names({ item: {}, getApplicableEffects: () => null, applicableEffects: null }), []);
  });
});
