export interface SubnetValidatorRecord {
  uid: number;
  hotkey: string;
  name?: string;
  stake: number;
  emission: number;
  weights: Record<string, number> | number[];
  lastUpdatedBlock?: number;
}

export interface SubnetSnapshot {
  netuid: number;
  subnetName?: string;
  blockNumber: number;
  capturedAt?: string;
  validators: SubnetValidatorRecord[];
}

export interface WeightAuditOptions {
  cosineThreshold?: number;
  staleBlockThreshold?: number;
  highStakeShareThreshold?: number;
}

export interface SimilarityPair {
  validatorA: { uid: number; hotkey: string; name?: string };
  validatorB: { uid: number; hotkey: string; name?: string };
  cosineSimilarity: number;
  flagged: boolean;
}

export interface WeightCopyCluster {
  clusterId: number;
  members: Array<{
    uid: number;
    hotkey: string;
    name?: string;
    stake: number;
    stakeShare: number;
    emissionShare: number;
  }>;
  memberCount: number;
  avgCosineSimilarity: number;
  minCosineSimilarity: number;
  combinedStakeShare: number;
  combinedEmissionShare: number;
}

export type ConcentrationBand =
  | "DECENTRALIZED"
  | "MODERATELY_CONCENTRATED"
  | "HIGHLY_CONCENTRATED";

export interface ConcentrationMetrics {
  hhi: number;
  normalizedHhi: number;
  gini: number;
  top3Share: number;
  band: ConcentrationBand;
}

export interface ValidatorFlag {
  uid: number;
  hotkey: string;
  name?: string;
  stake: number;
  stakeShare: number;
  blocksSinceUpdate: number | null;
  reasons: string[];
}

export type RiskLevel = "LOW" | "MEDIUM" | "HIGH" | "CRITICAL";

export interface SubnetAnomalyReport {
  netuid: number;
  subnetName: string;
  blockNumber: number;
  validatorCount: number;
  activeWeightValidators: number;
  totalStake: number;
  totalEmission: number;
  cosineThreshold: number;
  staleBlockThreshold: number;
  stakeConcentration: ConcentrationMetrics;
  emissionConcentration: ConcentrationMetrics;
  flaggedPairs: SimilarityPair[];
  topPairs: SimilarityPair[];
  weightCopyClusters: WeightCopyCluster[];
  zeroWeightValidators: ValidatorFlag[];
  staleValidators: ValidatorFlag[];
  riskScore: number;
  riskLevel: RiskLevel;
  findings: string[];
}

function round4(value: number): number {
  return Math.round(value * 10000) / 10000;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

export function classifyHhi(hhi: number): ConcentrationBand {
  if (hhi >= 2500) return "HIGHLY_CONCENTRATED";
  if (hhi >= 1500) return "MODERATELY_CONCENTRATED";
  return "DECENTRALIZED";
}

export function computeHHI(values: number[]): { hhi: number; normalizedHhi: number; top3Share: number } {
  const clean = values.map((v) => (Number.isFinite(v) && v > 0 ? v : 0));
  const total = clean.reduce((acc, v) => acc + v, 0);
  if (total <= 0) {
    return { hhi: 0, normalizedHhi: 0, top3Share: 0 };
  }
  const shares = clean.map((v) => v / total);
  const normalizedHhi = shares.reduce((acc, s) => acc + s * s, 0);
  const hhi = normalizedHhi * 10000;
  const top3Share = [...shares]
    .sort((a, b) => b - a)
    .slice(0, 3)
    .reduce((acc, s) => acc + s, 0);

  return {
    hhi: round2(hhi),
    normalizedHhi: round4(normalizedHhi),
    top3Share: round4(top3Share)
  };
}

export function computeGini(values: number[]): number {
  const clean = values.map((v) => (Number.isFinite(v) && v > 0 ? v : 0)).sort((a, b) => a - b);
  const n = clean.length;
  if (n === 0) return 0;
  const total = clean.reduce((acc, v) => acc + v, 0);
  if (total <= 0) return 0;

  let weightedSum = 0;
  for (let i = 0; i < n; i++) {
    weightedSum += (2 * (i + 1) - n - 1) * clean[i];
  }
  const gini = weightedSum / (n * total);
  return round4(Math.max(0, Math.min(1, gini)));
}

export function computeCosineSimilarity(vecA: number[], vecB: number[]): number {
  if (vecA.length !== vecB.length || vecA.length === 0) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < vecA.length; i++) {
    const a = vecA[i];
    const b = vecB[i];
    dot += a * b;
    normA += a * a;
    normB += b * b;
  }
  if (normA <= 0 || normB <= 0) return 0;
  const sim = dot / (Math.sqrt(normA) * Math.sqrt(normB));
  return round4(Math.max(0, Math.min(1, sim)));
}

function buildAlignedWeightVectors(validators: SubnetValidatorRecord[]): {
  keys: string[];
  vectors: number[][];
  isZeroVector: boolean[];
} {
  const keySet = new Set<string>();
  for (const v of validators) {
    if (Array.isArray(v.weights)) {
      for (let i = 0; i < v.weights.length; i++) {
        keySet.add(String(i));
      }
    } else if (v.weights && typeof v.weights === "object") {
      for (const k of Object.keys(v.weights)) {
        keySet.add(k);
      }
    }
  }

  const keys = Array.from(keySet).sort((a, b) => {
    const na = Number(a);
    const nb = Number(b);
    if (Number.isFinite(na) && Number.isFinite(nb)) return na - nb;
    return a.localeCompare(b);
  });

  const vectors: number[][] = [];
  const isZeroVector: boolean[] = [];

  for (const v of validators) {
    const vec = keys.map((k) => {
      if (Array.isArray(v.weights)) {
        const idx = Number(k);
        const raw = Number.isInteger(idx) ? v.weights[idx] : 0;
        return Number.isFinite(raw) && raw > 0 ? raw : 0;
      }
      const raw = v.weights?.[k] ?? 0;
      return Number.isFinite(raw) && raw > 0 ? raw : 0;
    });
    const sum = vec.reduce((acc, x) => acc + x, 0);
    vectors.push(vec);
    isZeroVector.push(sum <= 0);
  }

  return { keys, vectors, isZeroVector };
}

export function auditSubnetWeights(
  snapshot: SubnetSnapshot,
  options: WeightAuditOptions = {}
): SubnetAnomalyReport {
  const cosineThreshold = options.cosineThreshold ?? 0.985;
  const staleBlockThreshold = options.staleBlockThreshold ?? 360;
  const highStakeShareThreshold = options.highStakeShareThreshold ?? 0.01;

  const validators = snapshot.validators ?? [];
  const totalStake = validators.reduce(
    (acc, v) => acc + (Number.isFinite(v.stake) && v.stake > 0 ? v.stake : 0),
    0
  );
  const totalEmission = validators.reduce(
    (acc, v) => acc + (Number.isFinite(v.emission) && v.emission > 0 ? v.emission : 0),
    0
  );

  const stakes = validators.map((v) => v.stake);
  const emissions = validators.map((v) => v.emission);

  const stakeHhi = computeHHI(stakes);
  const stakeGini = computeGini(stakes);
  const stakeConcentration: ConcentrationMetrics = {
    hhi: stakeHhi.hhi,
    normalizedHhi: stakeHhi.normalizedHhi,
    gini: stakeGini,
    top3Share: stakeHhi.top3Share,
    band: classifyHhi(stakeHhi.hhi)
  };

  const emissionHhi = computeHHI(emissions);
  const emissionGini = computeGini(emissions);
  const emissionConcentration: ConcentrationMetrics = {
    hhi: emissionHhi.hhi,
    normalizedHhi: emissionHhi.normalizedHhi,
    gini: emissionGini,
    top3Share: emissionHhi.top3Share,
    band: classifyHhi(emissionHhi.hhi)
  };

  const { vectors, isZeroVector } = buildAlignedWeightVectors(validators);

  // Pairwise cosine similarity
  const allPairs: SimilarityPair[] = [];
  const adjacency = new Map<number, Set<number>>();
  const pairSimLookup = new Map<string, number>();

  for (let i = 0; i < validators.length; i++) {
    if (isZeroVector[i]) continue;
    for (let j = i + 1; j < validators.length; j++) {
      if (isZeroVector[j]) continue;
      const sim = computeCosineSimilarity(vectors[i], vectors[j]);
      const flagged = sim >= cosineThreshold;
      const pair: SimilarityPair = {
        validatorA: {
          uid: validators[i].uid,
          hotkey: validators[i].hotkey,
          name: validators[i].name
        },
        validatorB: {
          uid: validators[j].uid,
          hotkey: validators[j].hotkey,
          name: validators[j].name
        },
        cosineSimilarity: sim,
        flagged
      };
      allPairs.push(pair);
      pairSimLookup.set(`${i}:${j}`, sim);

      if (flagged) {
        if (!adjacency.has(i)) adjacency.set(i, new Set());
        if (!adjacency.has(j)) adjacency.set(j, new Set());
        adjacency.get(i)!.add(j);
        adjacency.get(j)!.add(i);
      }
    }
  }

  allPairs.sort((a, b) => b.cosineSimilarity - a.cosineSimilarity);
  const flaggedPairs = allPairs.filter((p) => p.flagged);
  const topPairs = allPairs.slice(0, 10);

  // Connected components for weight-copying clusters
  const visited = new Set<number>();
  const weightCopyClusters: WeightCopyCluster[] = [];
  let clusterCounter = 1;

  for (const startIdx of adjacency.keys()) {
    if (visited.has(startIdx)) continue;
    const component: number[] = [];
    const queue: number[] = [startIdx];
    visited.add(startIdx);

    while (queue.length > 0) {
      const curr = queue.shift()!;
      component.push(curr);
      for (const neighbor of adjacency.get(curr) ?? []) {
        if (!visited.has(neighbor)) {
          visited.add(neighbor);
          queue.push(neighbor);
        }
      }
    }

    component.sort((a, b) => validators[a].uid - validators[b].uid);
    const sims: number[] = [];
    for (let a = 0; a < component.length; a++) {
      for (let b = a + 1; b < component.length; b++) {
        const idx1 = Math.min(component[a], component[b]);
        const idx2 = Math.max(component[a], component[b]);
        const s = pairSimLookup.get(`${idx1}:${idx2}`);
        if (s !== undefined) sims.push(s);
      }
    }

    const members = component.map((idx) => {
      const v = validators[idx];
      return {
        uid: v.uid,
        hotkey: v.hotkey,
        name: v.name,
        stake: v.stake,
        stakeShare: totalStake > 0 ? round4(v.stake / totalStake) : 0,
        emissionShare: totalEmission > 0 ? round4(v.emission / totalEmission) : 0
      };
    });

    const combinedStakeShare = round4(members.reduce((acc, m) => acc + m.stakeShare, 0));
    const combinedEmissionShare = round4(members.reduce((acc, m) => acc + m.emissionShare, 0));
    const avgCosineSimilarity =
      sims.length > 0 ? round4(sims.reduce((acc, s) => acc + s, 0) / sims.length) : 1;
    const minCosineSimilarity = sims.length > 0 ? round4(Math.min(...sims)) : 1;

    weightCopyClusters.push({
      clusterId: clusterCounter++,
      members,
      memberCount: members.length,
      avgCosineSimilarity,
      minCosineSimilarity,
      combinedStakeShare,
      combinedEmissionShare
    });
  }

  weightCopyClusters.sort((a, b) => b.combinedStakeShare - a.combinedStakeShare);

  // Stale & zero-weight flags
  const zeroWeightValidators: ValidatorFlag[] = [];
  const staleValidators: ValidatorFlag[] = [];

  for (let i = 0; i < validators.length; i++) {
    const v = validators[i];
    const stakeShare = totalStake > 0 ? round4(v.stake / totalStake) : 0;
    const blocksSinceUpdate =
      typeof v.lastUpdatedBlock === "number"
        ? Math.max(0, snapshot.blockNumber - v.lastUpdatedBlock)
        : null;

    if (isZeroVector[i]) {
      const reasons = ["Validator submitted empty or all-zero weight vector"];
      if (stakeShare >= highStakeShareThreshold) {
        reasons.push(
          `Holds ${(stakeShare * 100).toFixed(2)}% subnet stake while contributing zero active weights`
        );
      }
      zeroWeightValidators.push({
        uid: v.uid,
        hotkey: v.hotkey,
        name: v.name,
        stake: v.stake,
        stakeShare,
        blocksSinceUpdate,
        reasons
      });
    }

    if (blocksSinceUpdate !== null && blocksSinceUpdate > staleBlockThreshold) {
      staleValidators.push({
        uid: v.uid,
        hotkey: v.hotkey,
        name: v.name,
        stake: v.stake,
        stakeShare,
        blocksSinceUpdate,
        reasons: [
          `Weights last updated ${blocksSinceUpdate} blocks ago (threshold > ${staleBlockThreshold} blocks)`
        ]
      });
    }
  }

  // Risk score (0..100) and human-readable findings
  let riskScore = 0;
  const findings: string[] = [];

  if (weightCopyClusters.length > 0) {
    const maxClusterShare = Math.max(...weightCopyClusters.map((c) => c.combinedStakeShare));
    const totalClusterValidators = weightCopyClusters.reduce((acc, c) => acc + c.memberCount, 0);
    riskScore += Math.min(45, 18 + Math.round(maxClusterShare * 60) + (totalClusterValidators - 2) * 3);
    findings.push(
      `Detected ${weightCopyClusters.length} weight-copying cluster(s) (${totalClusterValidators} validators, cosine >= ${cosineThreshold}) controlling ${(maxClusterShare * 100).toFixed(1)}% max cluster stake.`
    );
  }

  if (stakeConcentration.band === "HIGHLY_CONCENTRATED") {
    riskScore += 25;
    findings.push(
      `Stake is highly concentrated (HHI=${stakeConcentration.hhi}, Gini=${stakeConcentration.gini}, Top-3=${(stakeConcentration.top3Share * 100).toFixed(1)}%).`
    );
  } else if (stakeConcentration.band === "MODERATELY_CONCENTRATED") {
    riskScore += 12;
    findings.push(
      `Stake is moderately concentrated (HHI=${stakeConcentration.hhi}, Gini=${stakeConcentration.gini}).`
    );
  }

  if (emissionConcentration.band === "HIGHLY_CONCENTRATED") {
    riskScore += 15;
    findings.push(
      `Emission is highly concentrated (HHI=${emissionConcentration.hhi}, Gini=${emissionConcentration.gini}).`
    );
  } else if (emissionConcentration.band === "MODERATELY_CONCENTRATED") {
    riskScore += 7;
  }

  if (zeroWeightValidators.length > 0) {
    riskScore += Math.min(10, zeroWeightValidators.length * 4);
    findings.push(
      `${zeroWeightValidators.length} validator(s) have zero/empty weights (UIDs: ${zeroWeightValidators.map((v) => v.uid).join(", ")}).`
    );
  }

  if (staleValidators.length > 0) {
    riskScore += Math.min(10, staleValidators.length * 4);
    findings.push(
      `${staleValidators.length} validator(s) have stale weights (> ${staleBlockThreshold} blocks old; UIDs: ${staleValidators.map((v) => v.uid).join(", ")}).`
    );
  }

  riskScore = Math.min(100, riskScore);

  let riskLevel: RiskLevel = "LOW";
  if (riskScore >= 70) riskLevel = "CRITICAL";
  else if (riskScore >= 45) riskLevel = "HIGH";
  else if (riskScore >= 20) riskLevel = "MEDIUM";

  if (findings.length === 0) {
    findings.push(
      "No weight-copying clusters, concentration spikes, or stale/zero-weight anomalies detected."
    );
  }

  return {
    netuid: snapshot.netuid,
    subnetName: snapshot.subnetName ?? `Subnet ${snapshot.netuid}`,
    blockNumber: snapshot.blockNumber,
    validatorCount: validators.length,
    activeWeightValidators: validators.length - zeroWeightValidators.length,
    totalStake: round2(totalStake),
    totalEmission: round4(totalEmission),
    cosineThreshold,
    staleBlockThreshold,
    stakeConcentration,
    emissionConcentration,
    flaggedPairs,
    topPairs,
    weightCopyClusters,
    zeroWeightValidators,
    staleValidators,
    riskScore,
    riskLevel,
    findings
  };
}
