// Post-build sketch module external-drawer door cuts (Pure ESM)
//
// Owns runtime stack-bound collection, config-derived cut replay, and segmented module-door rebuild routing.

import { getDrawersArray } from '../runtime/render_access.js';
import { getInternalGridMap } from '../runtime/cache_access.js';
import { getMirrorMaterial } from './render_ops.js';
import {
  DRAWER_SKETCH_DOOR_CUT_POLICY,
  DRAWER_SKETCH_SIZING_POLICY,
} from '../../shared/dimensions/drawer_sketch_policy.js';
import type { AppContainer, BuildContextLike, ThreeLike } from '../../../types/index.js';
import {
  DEFAULT_SKETCH_EXTERNAL_DRAWER_HEIGHT_M,
  readSketchDrawerHeightMFromItem,
  resolveSketchExternalDrawerMetrics,
  sketchStackFitsAvailableHeight,
} from '../features/sketch_drawer_sizing.js';
import { resolveSketchStackCenterYFromNormalizedItem } from '../features/sketch_stack_positioning.js';

import {
  asArray,
  asRecord,
  getDrawerEntryGroup,
  parseNum,
  readCtxLayoutSurface,
  readKey,
  type ValueRecord,
} from './post_build_extras_shared.js';
import { readSketchDoorSplitSelection } from './post_build_sketch_door_cuts_apply.js';
import { hasSketchExternalDrawerDoorCutsInConfig } from './sketch_external_drawer_door_cut_ownership.js';
import {
  readGeometryUserDataNumber,
  readGeometryUserDataNumberKey,
  readGeometryUserDataPositiveNumberKey,
} from './geometry_user_data_contracts.js';
import { readStringOrNull } from './post_build_visual_overlay_keys.js';
import { readBuiltInDeskDoorOpening } from './render_built_in_desk.js';
import {
  applySketchDrawerDoorCuts,
  createSketchDoorCutsRuntime,
  expandSketchDrawerCutBounds,
  groupSketchDrawerStackBounds,
  normalizeSketchDrawerCutIntervals,
  type SketchDrawerCutSegment,
  type SketchDrawerStackBounds,
} from './post_build_sketch_door_cuts_shared.js';

type SketchModuleDrawerStackBounds = SketchDrawerStackBounds & { key: string; stackKey: 'top' | 'bottom' };

type SketchModuleDrawerStackCollection = {
  bounds: SketchModuleDrawerStackBounds[];
  hasRuntimeModuleDrawers: { top: boolean; bottom: boolean };
};

function normalizeSketchModuleCutKey(value: unknown, stackKey: 'top' | 'bottom'): string | null {
  const key = readStringOrNull(value);
  if (!key) return null;
  if (stackKey === 'bottom') return key.startsWith('lower_') ? key : `lower_${key}`;
  return key.startsWith('lower_') ? key.slice('lower_'.length) : key;
}

function collectSketchModuleDeferredSplitKeys(
  ctx: BuildContextLike,
  stackKey: 'top' | 'bottom'
): Set<string> {
  const layoutRec = readCtxLayoutSurface(ctx);
  const moduleCfgList = asArray(readKey(layoutRec, 'moduleCfgList'));
  const keys = new Set<string>();
  for (let i = 0; i < moduleCfgList.length; i += 1) {
    if (!hasSketchExternalDrawerDoorCutsInConfig(moduleCfgList[i])) continue;
    const moduleKey = normalizeSketchModuleCutKey(String(i), stackKey);
    if (moduleKey) keys.add(moduleKey);
  }
  return keys;
}

function readSketchExternalDrawerCutsForModule(cfg: unknown, gridEntry: unknown): SketchDrawerCutSegment[] {
  const cfgRec = asRecord(cfg);
  const extra = asRecord(readKey(cfgRec, 'sketchExtras'));
  const list = asArray(readKey(extra, 'extDrawers'));
  const gridRec = asRecord(gridEntry);
  const bottomY = parseNum(readKey(gridRec, 'effectiveBottomY'));
  const topY = parseNum(readKey(gridRec, 'effectiveTopY'));
  if (!Number.isFinite(bottomY) || !Number.isFinite(topY) || topY <= bottomY) return [];
  const spanH = topY - bottomY;

  const cuts: SketchDrawerCutSegment[] = [];
  for (let i = 0; i < list.length; i++) {
    const it = asRecord(list[i]);
    if (!it) continue;
    const countRaw = parseNum(readKey(it, 'count'));
    const drawerCount = Number.isFinite(countRaw)
      ? Math.max(
          DRAWER_SKETCH_SIZING_POLICY.externalCountMin,
          Math.min(DRAWER_SKETCH_SIZING_POLICY.externalCountMax, Math.floor(countRaw))
        )
      : DRAWER_SKETCH_SIZING_POLICY.externalCountMin;
    const metrics = resolveSketchExternalDrawerMetrics({
      drawerCount,
      drawerHeightM: readSketchDrawerHeightMFromItem(it, DEFAULT_SKETCH_EXTERNAL_DRAWER_HEIGHT_M),
    });
    const stackH = metrics.stackH;
    if (!sketchStackFitsAvailableHeight(stackH, Math.max(0, topY - bottomY))) continue;
    const centerY = resolveSketchStackCenterYFromNormalizedItem({
      item: it,
      bottomY,
      topY,
      totalHeight: spanH,
      stackH,
    });
    if (centerY == null || !Number.isFinite(centerY)) continue;
    const baseY = centerY - stackH / 2;
    const frontInset = DRAWER_SKETCH_DOOR_CUT_POLICY.externalDoorCutFrontInsetM;
    const surroundingGap = DRAWER_SKETCH_DOOR_CUT_POLICY.externalDoorCutSurroundingGapM;
    const faceMinY = baseY + frontInset - surroundingGap;
    const faceMaxY = baseY + stackH - frontInset + surroundingGap;
    cuts.push({ yMin: faceMinY, yMax: faceMaxY });
  }
  return normalizeSketchDrawerCutIntervals(cuts);
}

function collectSketchModuleExternalDrawerStackBounds(App: AppContainer): SketchModuleDrawerStackCollection {
  const drawersArr = getDrawersArray(App);
  const hasRuntimeModuleDrawers = { top: false, bottom: false };
  if (!drawersArr.length) return { bounds: [], hasRuntimeModuleDrawers };
  const stacks = new Map<string, SketchModuleDrawerStackBounds>();
  for (const [i, entry] of drawersArr.entries()) {
    const g = getDrawerEntryGroup(entry);
    const ud = asRecord(g && g.userData);
    if (!g || !ud || ud.__wpSketchExtDrawer !== true) continue;
    const stackKey = ud.__wpStack === 'bottom' ? 'bottom' : 'top';
    hasRuntimeModuleDrawers[stackKey] = true;
    const moduleKeyRaw = readStringOrNull(ud.__wpSketchModuleKey) || readStringOrNull(ud.moduleIndex);
    const moduleKey = normalizeSketchModuleCutKey(moduleKeyRaw, stackKey);
    if (!moduleKey) continue;
    const drawerId = readStringOrNull(ud.__wpSketchExtDrawerId) || readStringOrNull(ud.partId) || String(i);
    const width = readGeometryUserDataPositiveNumberKey(ud, '__doorWidth') ?? NaN;
    const height = readGeometryUserDataPositiveNumberKey(ud, '__doorHeight') ?? NaN;
    const centerYBase = readGeometryUserDataNumber(g.position?.y) ?? NaN;
    const faceOffsetY = readGeometryUserDataNumberKey(ud, '__wpFaceOffsetY') ?? 0;
    const centerY = centerYBase + faceOffsetY;
    const faceMinY = readGeometryUserDataNumberKey(ud, '__wpFaceMinY') ?? NaN;
    const faceMaxY = readGeometryUserDataNumberKey(ud, '__wpFaceMaxY') ?? NaN;
    const faceMetaValid = Number.isFinite(faceMinY) && Number.isFinite(faceMaxY) && faceMaxY > faceMinY;
    const effectiveHeight = faceMetaValid ? faceMaxY - faceMinY : height;
    const effectiveCenterY = faceMetaValid ? (faceMinY + faceMaxY) / 2 : centerY;
    const faceOffsetX = readGeometryUserDataNumberKey(ud, '__wpFaceOffsetX') ?? 0;
    const centerXBase = readGeometryUserDataNumber(g.position?.x) ?? 0;
    const centerX = centerXBase + faceOffsetX;
    if (
      !Number.isFinite(width) ||
      width <= 0 ||
      !Number.isFinite(effectiveHeight) ||
      effectiveHeight <= 0 ||
      !Number.isFinite(effectiveCenterY) ||
      !Number.isFinite(centerX)
    )
      continue;
    const xMin = centerX - width / 2;
    const xMax = centerX + width / 2;
    const yMin = effectiveCenterY - effectiveHeight / 2;
    const yMax = effectiveCenterY + effectiveHeight / 2;
    const stackMapKey = `${stackKey}::${moduleKey}::${drawerId}`;
    const prev = stacks.get(stackMapKey);
    if (prev) {
      prev.xMin = Math.min(prev.xMin, xMin);
      prev.xMax = Math.max(prev.xMax, xMax);
      prev.yMin = Math.min(prev.yMin, yMin);
      prev.yMax = Math.max(prev.yMax, yMax);
    } else {
      stacks.set(stackMapKey, { key: moduleKey, stackKey, xMin, xMax, yMin, yMax });
    }
  }
  return { bounds: Array.from(stacks.values()), hasRuntimeModuleDrawers };
}

export function applySketchExternalDrawerDoorCuts(args: {
  App: AppContainer;
  THREE: ThreeLike;
  ctx: BuildContextLike;
  cfg: ValueRecord;
  bodyMat: unknown;
  globalFrontMat: unknown;
  stackKey: 'top' | 'bottom';
  allowConfigDerivedCuts?: boolean;
  collectSuppressedHandlePartIds?: (partIds: string[]) => void;
}): void {
  const { App, THREE, ctx, cfg, bodyMat, globalFrontMat, stackKey } = args;
  const allowConfigDerivedCuts = args.allowConfigDerivedCuts !== false;
  const surroundingGap = DRAWER_SKETCH_DOOR_CUT_POLICY.externalDoorCutSurroundingGapM;
  const runtimeStackCollection = collectSketchModuleExternalDrawerStackBounds(App);
  const deskBounds = getDrawersArray(App).flatMap(drawer => {
    const opening = readBuiltInDeskDoorOpening(drawer);
    if (!opening || opening.host.boxIsStandalone || opening.host.stack !== stackKey) return [];
    const key = normalizeSketchModuleCutKey(String(opening.host.moduleKey), stackKey);
    if (!key) return [];
    const { boxId, geometry } = opening.host;
    return [
      {
        key,
        xMin: boxId ? geometry.leftX : -Infinity,
        xMax: boxId ? geometry.rightX : Infinity,
        yMin: opening.yMin,
        yMax: opening.yMax,
        ...(opening.keepShortLeaves ? { keepShortLeaves: true } : {}),
      },
    ];
  });
  const desksByModule = groupSketchDrawerStackBounds(deskBounds);
  const runtimeBounds = runtimeStackCollection.bounds
    .filter(item => item.stackKey === stackKey)
    .map(item => ({ key: item.key, ...expandSketchDrawerCutBounds(item, surroundingGap) }));
  let stacksByModule = groupSketchDrawerStackBounds(runtimeBounds);
  const splitMap = asRecord(readKey(cfg, 'splitDoorsMap'));
  const deferredSplitModuleKeys = collectSketchModuleDeferredSplitKeys(ctx, stackKey);
  const runtimeDrawerOwnerBlocksConfigFallback =
    !stacksByModule.size && runtimeStackCollection.hasRuntimeModuleDrawers[stackKey];

  if (!stacksByModule.size && allowConfigDerivedCuts && !runtimeDrawerOwnerBlocksConfigFallback) {
    const layoutRec = readCtxLayoutSurface(ctx);
    const moduleCfgList = asArray(readKey(layoutRec, 'moduleCfgList'));
    const gridMap = getInternalGridMap(App, stackKey === 'bottom');
    const configDerivedBounds: Array<SketchDrawerStackBounds & { key: string }> = [];
    for (let i = 0; i < moduleCfgList.length; i++) {
      const cuts = readSketchExternalDrawerCutsForModule(
        moduleCfgList[i],
        readKey(asRecord(gridMap), String(i))
      );
      for (const cut of cuts) {
        const moduleKey = normalizeSketchModuleCutKey(String(i), stackKey);
        if (!moduleKey) continue;
        configDerivedBounds.push({
          key: moduleKey,
          xMin: -Infinity,
          xMax: Infinity,
          yMin: cut.yMin,
          yMax: cut.yMax,
        });
      }
    }
    stacksByModule = groupSketchDrawerStackBounds(configDerivedBounds);
  }

  // This pass may replay split positions only for modules whose regular hinged
  // builder deliberately deferred split geometry because sketch external drawers
  // own that door. A split map by itself is not ownership: normal split leaves are
  // already emitted by the hinged-door builder and replaying the same positions on
  // those leaves recursively subdivides them (1 cut -> 3 -> 7 ...).
  if (!stacksByModule.size && !desksByModule.size && (!splitMap || !deferredSplitModuleKeys.size)) return;

  const runtime = createSketchDoorCutsRuntime({
    App,
    THREE,
    ctx,
    cfg,
    bodyMat,
    globalFrontMat,
    getMirrorMaterial: () =>
      getMirrorMaterial({
        App,
        THREE,
        materialSnapshot: { cfgSnapshot: cfg, sketchMode: ctx.flags?.sketchMode === true },
      }),
    stackKey,
  });
  applySketchDrawerDoorCuts({
    App,
    runtime,
    ...(args.collectSuppressedHandlePartIds
      ? { collectSuppressedHandlePartIds: args.collectSuppressedHandlePartIds }
      : {}),
    selectDoorCuts: (_entry, _g, ud) => {
      if (readStringOrNull(ud.__wpSketchBoxId)) return null;
      const doorStack = typeof ud.__wpStack === 'string' ? String(ud.__wpStack) : 'top';
      if (doorStack !== stackKey) return null;
      const moduleKey = normalizeSketchModuleCutKey(
        readStringOrNull(ud.__wpSketchModuleKey) || readStringOrNull(ud.moduleIndex),
        stackKey
      );
      if (!moduleKey) return null;
      const partId = typeof ud.partId === 'string' ? String(ud.partId) : `${moduleKey}_full`;
      const stacks = stacksByModule.get(moduleKey) || [];
      const deskCuts = desksByModule.get(moduleKey) ?? [];
      const { basePartId: splitBasePartId, splitPosList } = readSketchDoorSplitSelection(cfg, partId);
      // Only the canonical source door may be rebuilt by this post-build pass.
      // Authored leaves such as d0_top/d0_bot/d0_mid1 normalize back to d0;
      // replaying split positions on them is the recursive 1 -> 3 -> 7 failure.
      const isCanonicalSourceDoor = partId === splitBasePartId || partId === `${splitBasePartId}_full`;
      if (!isCanonicalSourceDoor) {
        return deskCuts.length ? { stacks: [], deskOpenings: deskCuts, basePartId: partId } : null;
      }
      const ownsDeferredSplit = deferredSplitModuleKeys.has(moduleKey);
      const winterPlan = asRecord(ud.__wpWinterBraceDoorPlan);
      const lineCutsY = Array.isArray(winterPlan?.cuts)
        ? winterPlan.cuts.filter((y): y is number => typeof y === 'number' && Number.isFinite(y))
        : [];
      const fixedBelowY = typeof winterPlan?.fixedBelowY === 'number' ? winterPlan.fixedBelowY : null;
      if (
        !stacks.length &&
        !deskCuts.length &&
        !(ownsDeferredSplit && (splitPosList.length || lineCutsY.length))
      )
        return null;
      return {
        stacks,
        deskOpenings: deskCuts,
        // A single surviving leaf keeps the source door's visual identity.
        basePartId: partId,
        splitPosList: stacks.length || ownsDeferredSplit ? splitPosList : [],
        lineCutsY,
        fixedBelowY,
      };
    },
  });
}
