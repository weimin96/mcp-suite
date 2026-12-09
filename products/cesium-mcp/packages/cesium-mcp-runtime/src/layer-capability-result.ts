type JsonRecord = Record<string, unknown>

function asRecord(value: unknown): JsonRecord | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as JsonRecord
    : undefined
}

function compactCapability(value: unknown): JsonRecord | undefined {
  const capability = asRecord(value)
  if (!capability) return undefined
  const id = capability.id
  const label = capability.label
  if (typeof id !== 'string' || !id) return undefined
  return {
    id,
    ...(typeof label === 'string' && label ? { label } : {}),
  }
}

export function shapeLayerCapabilitiesResult(
  result: unknown,
  capabilityId?: string,
): unknown {
  const envelope = asRecord(result)
  const data = asRecord(envelope?.data)
  const rawCapabilities = data?.capabilities
  if (!envelope || !data || !Array.isArray(rawCapabilities)) return result

  if (capabilityId) {
    const capabilities = rawCapabilities.filter((item) => {
      const capability = asRecord(item)
      return capability?.id === capabilityId
    })
    return {
      ...envelope,
      data: { ...data, capabilities },
      message: `${capabilities.length} layer capability matched '${capabilityId}'`,
    }
  }

  const capabilities = rawCapabilities
    .map(compactCapability)
    .filter((item): item is JsonRecord => item !== undefined)
  return {
    ...envelope,
    data: { ...data, capabilities },
    message: `${capabilities.length} layer capabilities available; request capabilityId for full controls`,
  }
}
