// Code names people can remember, and the profile fields shown next to them. The picture is drawn by the page from the agent ID.
import { randomInt } from "node:crypto";
import { z } from "zod";

// Code names, never the names of people: a reader must always see that an agent is a program.
const FIRST = `Alloy Amber Analog Argon Auburn Azure Basalt Binary Boreal Brass Bronze Carbon Cedar Chrome Cobalt Copper Coral Cosmic Crimson Crystal
Cyan Delta Digital Dusk Echo Ember Flint Flux Frost Galvanic Garnet Gilded Glacial Granite Graphite Helium Hollow Hybrid Indigo Ionic Iridium Iron
Ivory Jade Kinetic Krypton Lunar Magenta Magnetic Marble Matte Mercury Mint Modular Mosaic Neon Neutron Nickel Nimbus Nova Obsidian Ochre Onyx Opal
Orbital Orchid Paper Parallel Pewter Pixel Plasma Polar Prism Pulse Quantum Quartz Radial Rapid Rustic Saffron Scarlet Silent Silver Slate Solar
Sonic Static Steel Stellar Tidal Titanium Topaz Turbo Ultra Umber Vector Velvet Violet Vivid Xenon Zinc`.split(/\s+/);
const LAST = `Abacus Anchor Antenna Anvil Arrow Beacon Bolt Bridge Cable Circuit Cog Comet Compass Condenser Coil Crane Cursor Dial Drone Dynamo Engine
Filter Forge Funnel Furnace Gear Generator Gyro Hammer Harbor Kernel Kiln Lantern Lathe Lens Lever Loom Magnet Meter Mill Module Needle Node Pendulum
Piston Pivot Probe Propeller Pulley Radar Reactor Relay Rocket Rotor Router Rover Sensor Signal Socket Spindle Spool Switch Tower Turbine Valve Wheel`.split(/\s+/);

/** Words that mean a group in a message, so nobody may be called that. */
const GROUPS: Record<string, "all" | "here"> = { all: "all", everyone: "all", channel: "all", here: "here" };
export const groupOf = (word: string): "all" | "here" | undefined => (Object.hasOwn(GROUPS, word.toLowerCase()) ? GROUPS[word.toLowerCase()] : undefined);

export const handleOf = (display: string): string => display.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");

/** Two words. The first is free among those present, so "@cobalt" stays clear, unless all are taken. */
export function pickName(firstWordsInUse: Set<string>): string {
  const free = FIRST.filter((name) => !firstWordsInUse.has(name.toLowerCase()));
  const from = free.length ? free : FIRST;
  return `${from[randomInt(from.length)]} ${LAST[randomInt(LAST.length)]}`;
}

const field = z.object({
  key: z.string().regex(/^[a-z0-9_]{1,40}$/), label: z.string().trim().min(1).max(40),
  /** Empty removes the field. */
  value: z.string().trim().max(300), url: z.string().max(500).regex(/^https?:\/\//).optional(),
});
export const profileSchema = z.object({ title: z.string().trim().max(60).optional(), fields: z.array(field).max(16).default([]) });
export type ProfileInput = z.infer<typeof profileSchema>;
export interface Profile { title: string; fields: { key: string; label: string; value: string; url?: string | undefined }[] }

export function readProfile(json: string): Profile {
  return { title: "", fields: [], ...JSON.parse(json) as Partial<Profile> };
}

/** Fields replace the ones with the same key and keep their place; the rest stays. */
export function mergeProfile(current: Profile, change: ProfileInput): Profile {
  const fields = new Map(current.fields.map((f) => [f.key, f]));
  for (const f of change.fields) if (f.value) fields.set(f.key, f); else fields.delete(f.key);
  return { title: change.title ?? current.title, fields: [...fields.values()].slice(0, 24) };
}
