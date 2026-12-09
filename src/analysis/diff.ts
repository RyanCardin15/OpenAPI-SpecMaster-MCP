import { EndpointData, Reference, Schema } from '../types/openapi.js';
import { SpecIndex } from '../core/spec-index.js';
import { isReference, normalizeSchemaTypes } from '../core/ref-resolver.js';
import { ownGet, ownHas } from '../security/http-guard.js';

export interface DiffChange {
  category: 'endpoint' | 'parameter' | 'requestBody' | 'response' | 'schema' | 'security';
  breaking: boolean;
  changeType: 'added' | 'removed' | 'modified' | 'deprecated';
  target: string;
  message: string;
}

export interface SpecDiffReport {
  base: { title: string; version: string; endpoints: number; schemas: number };
  target: { title: string; version: string; endpoints: number; schemas: number };
  recommendedBump: 'major' | 'minor' | 'patch' | 'none';
  summary: {
    breakingCount: number;
    nonBreakingCount: number;
    endpointsAdded: number;
    endpointsRemoved: number;
    endpointsModified: number;
    schemasAdded: number;
    schemasRemoved: number;
    schemasModified: number;
  };
  breakingChanges: DiffChange[];
  nonBreakingChanges: DiffChange[];
}

function schemaTypeSig(raw: Schema | Reference | undefined, index: SpecIndex): string {
  if (!raw) return 'any';
  const resolved = isReference(raw) ? index.resolver.resolve<Schema>(raw) : raw;
  if (!resolved) return isReference(raw) ? raw.$ref : 'any';
  const { types, nullable } = normalizeSchemaTypes(resolved);
  const base = types.length > 0 ? types.join('|') : resolved.allOf ? 'allOf' : resolved.oneOf ? 'oneOf' : 'any';
  return nullable ? `${base}|null` : base;
}

function diffSchemaObject(
  baseRaw: Schema | Reference | undefined,
  targetRaw: Schema | Reference | undefined,
  baseIndex: SpecIndex,
  targetIndex: SpecIndex,
  context: { category: DiffChange['category']; target: string; direction: 'request' | 'response' | 'schema' },
  changes: DiffChange[],
  depth = 0
): void {
  if (depth > 4) return;
  if (!baseRaw && !targetRaw) return;

  const baseSchema = isReference(baseRaw) ? baseIndex.resolver.resolve<Schema>(baseRaw) : (baseRaw as Schema | undefined);
  const targetSchema = isReference(targetRaw)
    ? targetIndex.resolver.resolve<Schema>(targetRaw)
    : (targetRaw as Schema | undefined);

  if (!baseSchema || !targetSchema) return;

  const baseSig = schemaTypeSig(baseSchema, baseIndex);
  const targetSig = schemaTypeSig(targetSchema, targetIndex);
  if (baseSig !== targetSig) {
    changes.push({
      category: context.category,
      breaking: true,
      changeType: 'modified',
      target: context.target,
      message: `Type changed from "${baseSig}" to "${targetSig}".`,
    });
    return;
  }

  // Enum narrowing vs widening
  if (Array.isArray(baseSchema.enum) && Array.isArray(targetSchema.enum)) {
    const baseSet = new Set(baseSchema.enum.map((v) => JSON.stringify(v)));
    const targetSet = new Set(targetSchema.enum.map((v) => JSON.stringify(v)));
    for (const v of baseSet) {
      if (!targetSet.has(v)) {
        changes.push({
          category: context.category,
          breaking: true,
          changeType: 'removed',
          target: context.target,
          message: `Enum value ${v} was removed.`,
        });
      }
    }
    for (const v of targetSet) {
      if (!baseSet.has(v)) {
        changes.push({
          category: context.category,
          breaking: context.direction === 'response',
          changeType: 'added',
          target: context.target,
          message: `Enum value ${v} was added.`,
        });
      }
    }
  }

  // Required property changes
  const baseReq = new Set(baseSchema.required || []);
  const targetReq = new Set(targetSchema.required || []);
  for (const r of targetReq) {
    if (!baseReq.has(r)) {
      changes.push({
        category: context.category,
        breaking: context.direction !== 'response',
        changeType: 'modified',
        target: `${context.target}.${r}`,
        message: `Property "${r}" became required.`,
      });
    }
  }

  // Properties diff
  const baseProps = baseSchema.properties || {};
  const targetProps = targetSchema.properties || {};
  for (const propName of Object.keys(baseProps)) {
    if (!ownHas(targetProps, propName)) {
      changes.push({
        category: context.category,
        breaking: true,
        changeType: 'removed',
        target: `${context.target}.${propName}`,
        message: `Property "${propName}" was removed.`,
      });
    } else {
      diffSchemaObject(
        ownGet(baseProps, propName),
        ownGet(targetProps, propName),
        baseIndex,
        targetIndex,
        { ...context, target: `${context.target}.${propName}` },
        changes,
        depth + 1
      );
    }
  }

  for (const propName of Object.keys(targetProps)) {
    if (!ownHas(baseProps, propName)) {
      const isReq = targetReq.has(propName);
      changes.push({
        category: context.category,
        breaking: isReq && context.direction !== 'response',
        changeType: 'added',
        target: `${context.target}.${propName}`,
        message: `New ${isReq ? 'required ' : 'optional '}property "${propName}" added.`,
      });
    }
  }
}

function diffEndpoint(
  baseEp: EndpointData,
  targetEp: EndpointData,
  baseIndex: SpecIndex,
  targetIndex: SpecIndex,
  changes: DiffChange[]
): void {
  const epLabel = `${baseEp.method} ${baseEp.path}`;

  if (!baseEp.deprecated && targetEp.deprecated) {
    changes.push({
      category: 'endpoint',
      breaking: false,
      changeType: 'deprecated',
      target: epLabel,
      message: `Endpoint ${epLabel} was marked deprecated.`,
    });
  }

  // Parameters diff
  const baseParams = new Map(baseEp.parameters.map((p) => [`${p.in}:${p.name}`, p]));
  const targetParams = new Map(targetEp.parameters.map((p) => [`${p.in}:${p.name}`, p]));

  for (const [key, bp] of baseParams.entries()) {
    const tp = targetParams.get(key);
    if (!tp) {
      changes.push({
        category: 'parameter',
        breaking: Boolean(bp.required || bp.in === 'path'),
        changeType: 'removed',
        target: `${epLabel} param ${bp.name} (${bp.in})`,
        message: `Parameter "${bp.name}" (${bp.in}) was removed.`,
      });
    } else {
      if (!bp.required && tp.required) {
        changes.push({
          category: 'parameter',
          breaking: true,
          changeType: 'modified',
          target: `${epLabel} param ${bp.name} (${bp.in})`,
          message: `Parameter "${bp.name}" (${bp.in}) became required.`,
        });
      }
      const bSig = schemaTypeSig(bp.schema, baseIndex);
      const tSig = schemaTypeSig(tp.schema, targetIndex);
      if (bSig !== tSig) {
        changes.push({
          category: 'parameter',
          breaking: true,
          changeType: 'modified',
          target: `${epLabel} param ${bp.name} (${bp.in})`,
          message: `Parameter "${bp.name}" type changed from "${bSig}" to "${tSig}".`,
        });
      }
    }
  }

  for (const [key, tp] of targetParams.entries()) {
    if (!baseParams.has(key)) {
      changes.push({
        category: 'parameter',
        breaking: Boolean(tp.required),
        changeType: 'added',
        target: `${epLabel} param ${tp.name} (${tp.in})`,
        message: `New ${tp.required ? 'required' : 'optional'} parameter "${tp.name}" (${tp.in}) added.`,
      });
    }
  }

  // Request body diff
  if (!baseEp.requestBody && targetEp.requestBody) {
    changes.push({
      category: 'requestBody',
      breaking: Boolean(targetEp.requestBody.required),
      changeType: 'added',
      target: `${epLabel} requestBody`,
      message: `Request body added (required: ${Boolean(targetEp.requestBody.required)}).`,
    });
  } else if (baseEp.requestBody && !targetEp.requestBody) {
    changes.push({
      category: 'requestBody',
      breaking: true,
      changeType: 'removed',
      target: `${epLabel} requestBody`,
      message: `Request body was removed.`,
    });
  } else if (baseEp.requestBody && targetEp.requestBody) {
    if (!baseEp.requestBody.required && targetEp.requestBody.required) {
      changes.push({
        category: 'requestBody',
        breaking: true,
        changeType: 'modified',
        target: `${epLabel} requestBody`,
        message: 'Request body became required.',
      });
    }
    const baseContent = baseEp.requestBody.content || {};
    const targetContent = targetEp.requestBody.content || {};
    for (const [mt, media] of Object.entries(baseContent)) {
      if (!ownHas(targetContent, mt)) {
        changes.push({
          category: 'requestBody',
          breaking: true,
          changeType: 'removed',
          target: `${epLabel} requestBody[${mt}]`,
          message: `Request media type "${mt}" was removed.`,
        });
      } else {
        diffSchemaObject(
          media.schema,
          targetContent[mt].schema,
          baseIndex,
          targetIndex,
          { category: 'requestBody', target: `${epLabel} requestBody[${mt}]`, direction: 'request' },
          changes
        );
      }
    }
  }

  // Responses diff
  for (const [code, baseResp] of Object.entries(baseEp.responses)) {
    const targetResp = ownGet(targetEp.responses, code);
    if (!targetResp) {
      const isSuccess = code.startsWith('2');
      changes.push({
        category: 'response',
        breaking: isSuccess,
        changeType: 'removed',
        target: `${epLabel} response ${code}`,
        message: `Response status ${code} was removed.`,
      });
    } else if (baseResp.content) {
      for (const [mt, media] of Object.entries(baseResp.content)) {
        const targetMedia = ownGet(targetResp.content, mt);
        if (!targetMedia) {
          changes.push({
            category: 'response',
            breaking: code.startsWith('2'),
            changeType: 'removed',
            target: `${epLabel} response ${code}[${mt}]`,
            message: `Response ${code} media type "${mt}" was removed.`,
          });
        } else {
          diffSchemaObject(
            media.schema,
            targetMedia.schema,
            baseIndex,
            targetIndex,
            { category: 'response', target: `${epLabel} response ${code}[${mt}]`, direction: 'response' },
            changes
          );
        }
      }
    }
  }

  for (const code of Object.keys(targetEp.responses)) {
    if (!ownHas(baseEp.responses, code)) {
      changes.push({
        category: 'response',
        breaking: false,
        changeType: 'added',
        target: `${epLabel} response ${code}`,
        message: `New response status ${code} added.`,
      });
    }
  }

  // Security diff (effective security)
  const baseAuth = baseEp.effectiveSecurity.length > 0;
  const targetAuth = targetEp.effectiveSecurity.length > 0;
  if (!baseAuth && targetAuth) {
    changes.push({
      category: 'security',
      breaking: true,
      changeType: 'modified',
      target: `${epLabel} security`,
      message: 'Authentication is now required on a previously public endpoint.',
    });
  }
}

export function diffSpecs(baseIndex: SpecIndex, targetIndex: SpecIndex): SpecDiffReport {
  const changes: DiffChange[] = [];
  let endpointsAdded = 0;
  let endpointsRemoved = 0;
  const modifiedEndpointSet = new Set<string>();

  for (const [key, baseEp] of baseIndex.endpointByKey.entries()) {
    const targetEp = targetIndex.endpointByKey.get(key);
    if (!targetEp) {
      endpointsRemoved++;
      changes.push({
        category: 'endpoint',
        breaking: true,
        changeType: 'removed',
        target: `${baseEp.method} ${baseEp.path}`,
        message: `Endpoint ${baseEp.method} ${baseEp.path} was removed.`,
      });
    } else {
      const beforeCount = changes.length;
      diffEndpoint(baseEp, targetEp, baseIndex, targetIndex, changes);
      if (changes.length > beforeCount) {
        modifiedEndpointSet.add(key);
      }
    }
  }

  for (const [key, targetEp] of targetIndex.endpointByKey.entries()) {
    if (!baseIndex.endpointByKey.has(key)) {
      endpointsAdded++;
      changes.push({
        category: 'endpoint',
        breaking: false,
        changeType: 'added',
        target: `${targetEp.method} ${targetEp.path}`,
        message: `Endpoint ${targetEp.method} ${targetEp.path} was added.`,
      });
    }
  }

  // Component schemas diff
  let schemasAdded = 0;
  let schemasRemoved = 0;
  let schemasModified = 0;

  for (const name of baseIndex.schemaNames) {
    if (!ownHas(targetIndex.schemas, name)) {
      schemasRemoved++;
      changes.push({
        category: 'schema',
        breaking: true,
        changeType: 'removed',
        target: `#/components/schemas/${name}`,
        message: `Component schema "${name}" was removed.`,
      });
    } else {
      const beforeCount = changes.length;
      diffSchemaObject(
        baseIndex.getSchema(name),
        targetIndex.getSchema(name),
        baseIndex,
        targetIndex,
        { category: 'schema', target: `Schema:${name}`, direction: 'schema' },
        changes
      );
      if (changes.length > beforeCount) schemasModified++;
    }
  }

  for (const name of targetIndex.schemaNames) {
    if (!ownHas(baseIndex.schemas, name)) {
      schemasAdded++;
      changes.push({
        category: 'schema',
        breaking: false,
        changeType: 'added',
        target: `#/components/schemas/${name}`,
        message: `Component schema "${name}" was added.`,
      });
    }
  }

  const breakingChanges = changes.filter((c) => c.breaking);
  const nonBreakingChanges = changes.filter((c) => !c.breaking);

  let recommendedBump: SpecDiffReport['recommendedBump'] = 'none';
  if (breakingChanges.length > 0) {
    recommendedBump = 'major';
  } else if (endpointsAdded > 0 || schemasAdded > 0 || nonBreakingChanges.some((c) => c.changeType === 'added')) {
    recommendedBump = 'minor';
  } else if (nonBreakingChanges.length > 0) {
    recommendedBump = 'patch';
  }

  return {
    base: {
      title: baseIndex.spec.info.title,
      version: baseIndex.spec.info.version,
      endpoints: baseIndex.endpoints.length,
      schemas: baseIndex.schemaNames.length,
    },
    target: {
      title: targetIndex.spec.info.title,
      version: targetIndex.spec.info.version,
      endpoints: targetIndex.endpoints.length,
      schemas: targetIndex.schemaNames.length,
    },
    recommendedBump,
    summary: {
      breakingCount: breakingChanges.length,
      nonBreakingCount: nonBreakingChanges.length,
      endpointsAdded,
      endpointsRemoved,
      endpointsModified: modifiedEndpointSet.size,
      schemasAdded,
      schemasRemoved,
      schemasModified,
    },
    breakingChanges,
    nonBreakingChanges,
  };
}
