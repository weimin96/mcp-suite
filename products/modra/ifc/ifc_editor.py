#!/usr/bin/env python3
"""Bounded IFC4 source semantic editor.

The process reads one versioned JSON envelope from stdin. The envelope contains
the complete source STEP file as base64 plus a bounded list of typed semantic
operations. Source bytes are never read from a path and no file or shell command
is executed. The edited IFC is returned as exact bytes in base64 only after the
existing parser, IfcOpenShell schema validation, entity preservation checks and
geometry/spatial comparisons succeed.

Only two operations are supported:

* setElementAttribute: replace Name, Description or Tag on one explicit IfcElement.
* setElementProperty: replace the scalar value of an existing element-specific
  IfcPropertySingleValue. Property sets shared with other elements or type
  objects, unsupported property types/units and ambiguous lookups are rejected.

All operations are resolved before any edit is applied. A failure produces no
edited bytes, so callers can treat a response as all-or-nothing.
"""

from __future__ import annotations

import base64
import hashlib
import json
import math
import re
import sys
from dataclasses import dataclass, field
from typing import Any

import ifc_parser

FORMAT = "modra-ifc-editor"
REQUEST_FORMAT = "modra-ifc-editor-request"
VERSION = 1

MAX_REQUEST_BYTES = 48 * 1024 * 1024
MAX_SOURCE_BYTES = ifc_parser.MAX_INPUT_BYTES
MAX_EDITED_BYTES = ifc_parser.MAX_INPUT_BYTES
MAX_OUTPUT_BYTES = ifc_parser.MAX_OUTPUT_BYTES
MAX_OPERATIONS = 64
MAX_IDENTIFIER_LENGTH = 255
MAX_TYPE_NAME_LENGTH = 128
MAX_TEXT_LENGTH = 65_535
MAX_LABEL_LENGTH = 255
MAX_ERROR_RECORDS = 16

EXIT_OK = ifc_parser.EXIT_OK
EXIT_REJECTED = ifc_parser.EXIT_REJECTED
EXIT_UNSUPPORTED = ifc_parser.EXIT_UNSUPPORTED

ATTRIBUTE_FIELDS = {"Name": "name", "Description": "description", "Tag": "tag"}
ATTRIBUTE_LIMITS = {
    "Name": MAX_LABEL_LENGTH,
    "Description": MAX_TEXT_LENGTH,
    "Tag": MAX_LABEL_LENGTH,
}
STRING_VALUE_LIMITS = {
    "IfcLabel": MAX_LABEL_LENGTH,
    "IfcIdentifier": MAX_LABEL_LENGTH,
    "IfcName": MAX_LABEL_LENGTH,
    "IfcText": MAX_TEXT_LENGTH,
    "IfcDescription": MAX_TEXT_LENGTH,
}
SCALAR_PRIMITIVES = {"string", "integer", "boolean", "logical", "real", "number"}
IFC_TYPE_NAME = re.compile(r"^Ifc[A-Za-z][A-Za-z0-9_]*$")


class EditFailure(Exception):
    def __init__(self, outcome: str, code: str, message: str, details: Any = None) -> None:
        super().__init__(message)
        self.outcome = outcome
        self.code = code
        self.message = message
        self.details = details


def _rejected(code: str, message: str, details: Any = None) -> EditFailure:
    return EditFailure("rejected", code, message, details)


def _unsupported(code: str, message: str, details: Any = None) -> EditFailure:
    return EditFailure("unsupported", code, message, details)


def _from_parser_failure(failure: ifc_parser.ParseFailure) -> EditFailure:
    return EditFailure(failure.outcome, failure.code, failure.message, failure.details)


@dataclass
class ResolvedOperation:
    kind: str
    element: Any
    element_id: str
    element_class: str
    attribute: str | None = None
    value: Any = None
    previous: Any = None
    property_set: Any = None
    property_set_id: str | None = None
    property_set_name: str | None = None
    property_entity: Any = None
    property_name: str | None = None
    property_type: str | None = None
    skipped_attributes: dict[int, set[str]] = field(default_factory=dict)


def _sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _json_digest(value: Any) -> str:
    text = json.dumps(
        value,
        ensure_ascii=False,
        sort_keys=True,
        separators=(",", ":"),
        allow_nan=False,
    )
    return _sha256(text.encode("utf-8"))


def _canonical_value(value: Any) -> Any:
    if value is None or isinstance(value, (bool, int, str)):
        return value
    if isinstance(value, float):
        if not math.isfinite(value):
            return {"nonFinite": str(value)}
        return value
    if isinstance(value, (list, tuple)):
        return [_canonical_value(item) for item in value]
    if hasattr(value, "is_a") and callable(value.is_a):
        instance_id = getattr(value, "id", lambda: 0)()
        if instance_id:
            return {"ref": instance_id, "type": value.is_a()}
        wrapped = getattr(value, "wrappedValue", None)
        if wrapped is not None and wrapped is not value:
            return {"typed": value.is_a(), "value": _canonical_value(wrapped)}
        return {"type": value.is_a()}
    return str(value)


def _entity_snapshot(model: Any, schema: Any) -> dict[int, dict[str, Any]]:
    snapshot: dict[int, dict[str, Any]] = {}
    derived_names: dict[str, set[str]] = {}
    for entity in model:
        entity_type = entity.is_a()
        if entity_type not in derived_names:
            try:
                declaration = schema.declaration_by_name(entity_type)
                derived_names[entity_type] = {
                    attribute.name()
                    for attribute, is_derived in zip(declaration.all_attributes(), declaration.derived())
                    if is_derived
                }
            except Exception:
                derived_names[entity_type] = set()
        skip = derived_names[entity_type]
        attributes: dict[str, Any] = {}
        for name in entity.get_attribute_names():
            if name in skip:
                continue
            try:
                attributes[name] = _canonical_value(getattr(entity, name))
            except Exception:
                attributes[name] = {"unreadable": True}
        snapshot[entity.id()] = {"type": entity_type, "attributes": attributes}
    return snapshot


def _text_value(value: Any) -> str | None:
    if value is None:
        return None
    return str(value)


def _expect_object(value: Any, context: str) -> dict[str, Any]:
    if not isinstance(value, dict):
        raise _rejected("invalid_request", f"{context} must be a JSON object.")
    return value


def _expect_keys(value: dict[str, Any], allowed: set[str], context: str) -> None:
    unknown = sorted(set(value) - allowed)
    if unknown:
        raise _rejected(
            "invalid_request",
            f"{context} contains unsupported fields.",
            {"fields": unknown},
        )


def _expect_identifier(value: Any, context: str) -> str:
    if not isinstance(value, str) or not value or len(value) > MAX_IDENTIFIER_LENGTH:
        raise _rejected(
            "invalid_request",
            f"{context} must be a non-empty string of at most {MAX_IDENTIFIER_LENGTH} characters.",
        )
    return value


def _expect_optional_identifier(value: Any, context: str) -> str | None:
    if value is None:
        return None
    return _expect_identifier(value, context)


def _no_duplicate_keys(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    result: dict[str, Any] = {}
    for key, value in pairs:
        if key in result:
            raise ValueError(f"duplicate JSON key {key!r}")
        result[key] = value
    return result


def _reject_json_constant(value: str) -> Any:
    raise ValueError(f"non-finite JSON constant {value}")


def _parse_request(data: bytes) -> dict[str, Any]:
    try:
        text = data.decode("utf-8")
    except UnicodeDecodeError as exc:
        raise _rejected("invalid_request", "The editor request is not valid UTF-8 JSON.") from exc
    try:
        request = json.loads(
            text,
            object_pairs_hook=_no_duplicate_keys,
            parse_constant=_reject_json_constant,
        )
    except ValueError as exc:
        raise _rejected(
            "invalid_request",
            "The editor request is not valid JSON.",
            {"message": str(exc)[:300]},
        ) from exc
    request = _expect_object(request, "The editor request")
    _expect_keys(request, {"format", "version", "source", "operations"}, "The editor request")
    if request.get("format") != REQUEST_FORMAT:
        raise _rejected(
            "invalid_request",
            f"format must be {REQUEST_FORMAT!r}.",
        )
    version = request.get("version")
    if isinstance(version, bool) or not isinstance(version, int) or version != VERSION:
        raise _rejected("invalid_request", f"version must be {VERSION}.")
    return request


def _decode_source(source: Any) -> tuple[bytes, str | None]:
    source = _expect_object(source, "source")
    _expect_keys(source, {"base64", "sha256", "bytes"}, "source")
    encoded = source.get("base64")
    if not isinstance(encoded, str) or not encoded:
        raise _rejected("invalid_request", "source.base64 must be a non-empty string.")
    max_encoded = ((MAX_SOURCE_BYTES + 2) // 3) * 4
    if len(encoded) > max_encoded:
        raise _rejected(
            "source_too_large",
            f"Source IFC exceeds the {MAX_SOURCE_BYTES} byte limit.",
            {"maxBytes": MAX_SOURCE_BYTES},
        )
    try:
        data = base64.b64decode(encoded, validate=True)
    except Exception as exc:
        raise _rejected("invalid_source", "source.base64 is not valid Base64 data.") from exc
    if len(data) > MAX_SOURCE_BYTES:
        raise _rejected(
            "source_too_large",
            f"Source IFC exceeds the {MAX_SOURCE_BYTES} byte limit.",
            {"bytes": len(data), "maxBytes": MAX_SOURCE_BYTES},
        )
    declared_bytes = source.get("bytes")
    if declared_bytes is not None:
        if (
            isinstance(declared_bytes, bool)
            or not isinstance(declared_bytes, int)
            or declared_bytes != len(data)
        ):
            raise _rejected(
                "invalid_source",
                "source.bytes does not match the decoded source length.",
            )
    declared_sha = source.get("sha256")
    if declared_sha is not None:
        if not isinstance(declared_sha, str) or not re.fullmatch(r"[0-9a-fA-F]{64}", declared_sha):
            raise _rejected("invalid_request", "source.sha256 must be a 64-character hex digest.")
        declared_sha = declared_sha.lower()
    return data, declared_sha


def _operations(request: dict[str, Any]) -> list[dict[str, Any]]:
    operations = request.get("operations")
    if not isinstance(operations, list) or not operations:
        raise _rejected("invalid_request", "operations must be a non-empty array.")
    if len(operations) > MAX_OPERATIONS:
        raise _rejected(
            "limit_exceeded",
            f"The editor accepts at most {MAX_OPERATIONS} operations.",
            {"operations": len(operations), "maxOperations": MAX_OPERATIONS},
        )
    result = []
    for index, operation in enumerate(operations):
        operation = _expect_object(operation, f"operations[{index}]")
        kind = operation.get("kind")
        if kind == "setElementAttribute":
            _expect_keys(
                operation,
                {"kind", "globalId", "attribute", "value"},
                f"operations[{index}]",
            )
        elif kind == "setElementProperty":
            _expect_keys(
                operation,
                {
                    "kind",
                    "globalId",
                    "propertySetGlobalId",
                    "propertySetName",
                    "property",
                    "valueType",
                    "value",
                },
                f"operations[{index}]",
            )
        else:
            raise _rejected(
                "invalid_operation",
                f"operations[{index}].kind is not supported.",
                {"kind": kind},
            )
        result.append(operation)
    return result


def _schema_primitive(schema: Any, type_name: str) -> str | None:
    if not isinstance(type_name, str) or not IFC_TYPE_NAME.fullmatch(type_name):
        return None
    try:
        declaration = schema.declaration_by_name(type_name)
    except Exception:
        return None
    if not hasattr(declaration, "declared_type"):
        return None
    current = declaration.declared_type()
    for _ in range(16):
        kind = type(current).__name__
        if kind == "simple_type":
            primitive = current.declared_type()
            return primitive if primitive in SCALAR_PRIMITIVES else None
        if kind == "named_type":
            current = current.as_named_type().declared_type()
        elif kind == "type_declaration":
            current = current.declared_type()
        else:
            return None
    return None


def _value_error(message: str, details: Any = None) -> EditFailure:
    return _rejected("invalid_value", message, details)


def _measure_constraint(type_name: str, number: float) -> None:
    if type_name == "IfcNormalisedRatioMeasure" and not 0.0 <= number <= 1.0:
        raise _value_error("IfcNormalisedRatioMeasure must be between 0 and 1.")
    if type_name.startswith("IfcPositive") and number <= 0:
        raise _value_error(f"{type_name} must be positive.")
    if type_name.startswith("IfcNonNegative") and number < 0:
        raise _value_error(f"{type_name} must be non-negative.")
    if type_name == "IfcCountMeasure" and number < 0:
        raise _value_error("IfcCountMeasure must be non-negative.")


def _validate_text_value(value: str, limit: int, label: str) -> str:
    if len(value) > limit:
        raise _value_error(f"{label} exceeds {limit} characters.")
    if "\x00" in value:
        raise _value_error(f"{label} contains a NUL character.")
    try:
        value.encode("utf-8")
    except UnicodeEncodeError as exc:
        raise _value_error(f"{label} is not valid Unicode text.") from exc
    return value


def _normalize_scalar(type_name: str, primitive: str, value: Any) -> Any:
    if primitive == "string":
        if not isinstance(value, str):
            raise _value_error(f"{type_name} requires a JSON string.")
        return _validate_text_value(
            value, STRING_VALUE_LIMITS.get(type_name, MAX_TEXT_LENGTH), type_name
        )
    if primitive == "integer":
        if isinstance(value, bool) or not isinstance(value, int):
            raise _value_error(f"{type_name} requires a JSON integer.")
        if value < -2_147_483_648 or value > 2_147_483_647:
            raise _value_error(f"{type_name} is outside the signed 32-bit range.")
        _measure_constraint(type_name, float(value))
        return value
    if primitive in {"real", "number"}:
        if isinstance(value, bool) or not isinstance(value, (int, float)):
            raise _value_error(f"{type_name} requires a JSON number.")
        number = float(value)
        if not math.isfinite(number) or abs(number) > 1e308:
            raise _value_error(f"{type_name} requires a finite JSON number.")
        _measure_constraint(type_name, number)
        return number
    if primitive in {"boolean", "logical"}:
        if not isinstance(value, bool):
            raise _value_error(f"{type_name} requires a JSON boolean.")
        return value
    raise _unsupported("unsupported_value_type", f"{type_name} is not a supported scalar value type.")


def _resolve_element(model: Any, before: dict[str, Any], global_id: str, index: int) -> tuple[Any, str]:
    parsed_ids = {element["globalId"]: element for element in before["elements"]}
    element = None
    duplicates = []
    for candidate in model.by_type("IfcElement"):
        if getattr(candidate, "GlobalId", None) == global_id:
            duplicates.append(candidate)
            element = candidate
    if len(duplicates) > 1:
        raise _rejected(
            "ambiguous_element",
            "More than one IFC element has the requested GlobalId.",
            {"globalId": global_id, "count": len(duplicates)},
        )
    if element is None:
        raise _rejected(
            "element_not_found",
            "No IFC element has the requested GlobalId.",
            {"globalId": global_id, "operation": index},
        )
    if global_id not in parsed_ids:
        raise _unsupported(
            "unsupported_element",
            "The selected IFC element is not a parsed building element.",
            {"globalId": global_id, "ifcClass": element.is_a(), "operation": index},
        )
    return element, parsed_ids[global_id]["ifcClass"]


def _direct_property_sets(element: Any) -> list[Any]:
    result: list[Any] = []
    seen: set[int] = set()
    for relation in getattr(element, "IsDefinedBy", None) or ():
        if not relation.is_a("IfcRelDefinesByProperties"):
            continue
        definition = getattr(relation, "RelatingPropertyDefinition", None)
        if definition is None or not definition.is_a("IfcPropertySet"):
            continue
        key = definition.id()
        if key not in seen:
            seen.add(key)
            result.append(definition)
    return result


def _property_set_shared(model: Any, element: Any, property_set: Any) -> tuple[bool, dict[str, Any]]:
    target_id = element.id()
    relations = [
        relation
        for relation in model.by_type("IfcRelDefinesByProperties")
        if getattr(relation, "RelatingPropertyDefinition", None) is not None
        and relation.RelatingPropertyDefinition.id() == property_set.id()
    ]
    if len(relations) != 1:
        return True, {"relations": len(relations), "globalId": property_set.GlobalId}
    related = list(getattr(relations[0], "RelatedObjects", None) or ())
    if len(related) != 1 or related[0].id() != target_id:
        return True, {
            "globalId": property_set.GlobalId,
            "relatedObjects": len(related),
        }
    for type_object in model.by_type("IfcTypeObject"):
        for candidate in getattr(type_object, "HasPropertySets", None) or ():
            if candidate is not None and candidate.id() == property_set.id():
                return True, {
                    "globalId": property_set.GlobalId,
                    "typeObject": getattr(type_object, "GlobalId", None),
                }
    return False, {}


def _property_containers(model: Any, property_entity: Any) -> list[Any]:
    containers: list[Any] = []
    for container_type in ("IfcPropertySet", "IfcComplexProperty"):
        for container in model.by_type(container_type):
            for candidate in getattr(container, "HasProperties", None) or ():
                if candidate is not None and candidate.id() == property_entity.id():
                    containers.append(container)
                    break
    return containers


def _parser_property(before_element: dict[str, Any], property_set_id: str, property_name: str) -> dict[str, Any] | None:
    for property_set in before_element["propertySets"]:
        if property_set["globalId"] != property_set_id:
            continue
        for prop in property_set["properties"]:
            if prop["name"] == property_name:
                return prop
    return None


def _resolve_operations(
    model: Any,
    before: dict[str, Any],
    operations: list[dict[str, Any]],
    schema: Any,
) -> list[ResolvedOperation]:
    resolved: list[ResolvedOperation] = []
    seen_targets: set[tuple[Any, ...]] = set()

    for index, operation in enumerate(operations):
        kind = operation["kind"]
        global_id = _expect_identifier(operation.get("globalId"), f"operations[{index}].globalId")
        element, element_class = _resolve_element(model, before, global_id, index)

        if kind == "setElementAttribute":
            attribute = operation.get("attribute")
            if attribute not in ATTRIBUTE_FIELDS:
                raise _unsupported(
                    "unsupported_attribute",
                    "Only Name, Description and Tag can be edited on an IFC element.",
                    {"attribute": attribute, "operation": index},
                )
            if "value" not in operation:
                raise _rejected("invalid_operation", "setElementAttribute requires value.")
            value = operation["value"]
            if value is not None:
                if not isinstance(value, str):
                    raise _value_error(f"{attribute} requires a JSON string or null.")
                value = _validate_text_value(
                    value, ATTRIBUTE_LIMITS[attribute], attribute
                )
            target = ("attribute", element.id(), attribute)
            if target in seen_targets:
                raise _rejected(
                    "duplicate_operation",
                    "The same element attribute is edited more than once.",
                    {"globalId": global_id, "attribute": attribute},
                )
            seen_targets.add(target)
            previous = getattr(element, attribute, None)
            resolved.append(
                ResolvedOperation(
                    kind=kind,
                    element=element,
                    element_id=global_id,
                    element_class=element_class,
                    attribute=attribute,
                    value=value,
                    previous=previous,
                )
            )
            continue

        property_set_id = _expect_optional_identifier(
            operation.get("propertySetGlobalId"),
            f"operations[{index}].propertySetGlobalId",
        )
        property_set_name = _expect_optional_identifier(
            operation.get("propertySetName"),
            f"operations[{index}].propertySetName",
        )
        if property_set_id is None and property_set_name is None:
            raise _rejected(
                "invalid_operation",
                "setElementProperty requires propertySetGlobalId or propertySetName.",
            )
        property_name = _expect_identifier(
            operation.get("property"),
            f"operations[{index}].property",
        )
        value_type = operation.get("valueType")
        if (
            not isinstance(value_type, str)
            or not value_type
            or len(value_type) > MAX_TYPE_NAME_LENGTH
            or not IFC_TYPE_NAME.fullmatch(value_type)
        ):
            raise _rejected(
                "invalid_operation",
                "valueType must be an IFC scalar type name.",
            )
        if "value" not in operation:
            raise _rejected("invalid_operation", "setElementProperty requires value.")

        candidates = []
        for property_set in _direct_property_sets(element):
            candidate_id = getattr(property_set, "GlobalId", None)
            candidate_name = getattr(property_set, "Name", None)
            if property_set_id is not None and candidate_id != property_set_id:
                continue
            if property_set_name is not None and candidate_name != property_set_name:
                continue
            candidates.append(property_set)
        if not candidates:
            elsewhere = [
                property_set
                for property_set in model.by_type("IfcPropertySet")
                if (property_set_id is None or getattr(property_set, "GlobalId", None) == property_set_id)
                and (property_set_name is None or getattr(property_set, "Name", None) == property_set_name)
            ]
            if elsewhere:
                raise _rejected(
                    "shared_property_set",
                    "The matching property set is not directly attached only to the selected element.",
                    {
                        "globalId": global_id,
                        "propertySets": [
                            {
                                "globalId": getattr(candidate, "GlobalId", None),
                                "name": getattr(candidate, "Name", None),
                            }
                            for candidate in elsewhere[:MAX_ERROR_RECORDS]
                        ],
                    },
                )
            raise _rejected(
                "property_set_not_found",
                "The selected element has no directly attached property set matching the request.",
                {
                    "globalId": global_id,
                    "propertySetGlobalId": property_set_id,
                    "propertySetName": property_set_name,
                    "operation": index,
                },
            )
        if len(candidates) > 1:
            raise _rejected(
                "ambiguous_property_set",
                "More than one property set on the element matches the request.",
                {
                    "globalId": global_id,
                    "propertySetName": property_set_name,
                    "propertySets": [
                        {
                            "globalId": getattr(candidate, "GlobalId", None),
                            "name": getattr(candidate, "Name", None),
                        }
                        for candidate in candidates[:MAX_ERROR_RECORDS]
                    ],
                },
            )
        property_set = candidates[0]
        shared, shared_details = _property_set_shared(model, element, property_set)
        if shared:
            raise _rejected(
                "shared_property_set",
                "The property set is shared or attached through a type object and cannot be edited per element.",
                {"globalId": global_id, **shared_details},
            )

        matching = [
            prop
            for prop in (getattr(property_set, "HasProperties", None) or ())
            if getattr(prop, "Name", None) == property_name
        ]
        if not matching:
            raise _rejected(
                "property_not_found",
                "The property set has no property with the requested name.",
                {
                    "propertySetGlobalId": getattr(property_set, "GlobalId", None),
                    "property": property_name,
                    "operation": index,
                },
            )
        if len(matching) > 1:
            raise _rejected(
                "ambiguous_property",
                "The property set contains more than one property with the requested name.",
                {
                    "propertySetGlobalId": getattr(property_set, "GlobalId", None),
                    "property": property_name,
                    "count": len(matching),
                },
            )
        property_entity = matching[0]
        containers = _property_containers(model, property_entity)
        if len(containers) != 1:
            raise _rejected(
                "shared_property",
                "The property is referenced by more than one property container.",
                {
                    "propertySetGlobalId": getattr(property_set, "GlobalId", None),
                    "property": property_name,
                    "containers": len(containers),
                },
            )
        if not property_entity.is_a("IfcPropertySingleValue"):
            raise _unsupported(
                "unsupported_property_type",
                "Only IfcPropertySingleValue properties can be edited.",
                {
                    "propertySetGlobalId": getattr(property_set, "GlobalId", None),
                    "property": property_name,
                    "ifcClass": property_entity.is_a(),
                },
            )
        unit = getattr(property_entity, "Unit", None)
        if unit is not None:
            raise _unsupported(
                "unsupported_units",
                "Properties with an explicit unit are not supported.",
                {
                    "propertySetGlobalId": getattr(property_set, "GlobalId", None),
                    "property": property_name,
                    "unit": unit.is_a(),
                },
            )
        nominal = getattr(property_entity, "NominalValue", None)
        if nominal is None or not hasattr(nominal, "is_a"):
            raise _unsupported(
                "unsupported_property_value",
                "The property has no typed scalar nominal value.",
                {
                    "propertySetGlobalId": getattr(property_set, "GlobalId", None),
                    "property": property_name,
                },
            )
        existing_type = nominal.is_a()
        existing_primitive = _schema_primitive(schema, existing_type)
        if existing_primitive is None:
            raise _unsupported(
                "unsupported_property_type",
                "The existing property value type is not a supported scalar.",
                {
                    "propertySetGlobalId": getattr(property_set, "GlobalId", None),
                    "property": property_name,
                    "valueType": existing_type,
                },
            )
        requested_primitive = _schema_primitive(schema, value_type)
        if requested_primitive is None:
            raise _unsupported(
                "unsupported_value_type",
                "The requested value type is not a supported IFC scalar.",
                {"valueType": value_type},
            )
        if value_type != existing_type:
            raise _rejected(
                "property_type_mismatch",
                "The requested value type must match the existing property value type.",
                {
                    "propertySetGlobalId": getattr(property_set, "GlobalId", None),
                    "property": property_name,
                    "existingType": existing_type,
                    "requestedType": value_type,
                },
            )
        value = _normalize_scalar(existing_type, existing_primitive, operation.get("value"))

        target = ("property", property_entity.id(), property_set.id())
        if target in seen_targets:
            raise _rejected(
                "duplicate_operation",
                "The same property is edited more than once.",
                {
                    "globalId": global_id,
                    "propertySetGlobalId": getattr(property_set, "GlobalId", None),
                    "property": property_name,
                },
            )
        seen_targets.add(target)

        before_element = next(
            (item for item in before["elements"] if item["globalId"] == global_id),
            None,
        )
        parser_prop = (
            _parser_property(before_element, getattr(property_set, "GlobalId", None), property_name)
            if before_element is not None
            else None
        )
        if parser_prop is None or parser_prop.get("valueType") != existing_type:
            raise _rejected(
                "property_state_mismatch",
                "The parser view of the property does not match the IfcOpenShell entity.",
                {
                    "propertySetGlobalId": getattr(property_set, "GlobalId", None),
                    "property": property_name,
                },
            )
        resolved.append(
            ResolvedOperation(
                kind=kind,
                element=element,
                element_id=global_id,
                element_class=element_class,
                value=value,
                previous=parser_prop.get("value"),
                property_set=property_set,
                property_set_id=getattr(property_set, "GlobalId", None),
                property_set_name=getattr(property_set, "Name", None),
                property_entity=property_entity,
                property_name=property_name,
                property_type=existing_type,
            )
        )

    skipped: dict[int, set[str]] = {}
    for item in resolved:
        if item.kind == "setElementAttribute":
            skipped.setdefault(item.element.id(), set()).add(item.attribute or "")
        else:
            skipped.setdefault(item.property_entity.id(), set()).add("NominalValue")
    for item in resolved:
        item.skipped_attributes = skipped
    return resolved


def _apply_operations(model: Any, resolved: list[ResolvedOperation]) -> None:
    for item in resolved:
        try:
            if item.kind == "setElementAttribute":
                setattr(item.element, item.attribute, item.value)
            else:
                typed_value = model.create_entity(item.property_type, item.value)
                item.property_entity.NominalValue = typed_value
        except EditFailure:
            raise
        except Exception as exc:
            raise _rejected(
                "edit_failed",
                "IfcOpenShell could not apply an edit.",
                {
                    "globalId": item.element_id,
                    "kind": item.kind,
                    "exception": type(exc).__name__,
                    "message": str(exc)[:300],
                },
            ) from exc


def _validate_schema(ifcvalidate: Any, model: Any, phase: str) -> bool:
    if ifcvalidate is None:
        return False
    logger = ifcvalidate.json_logger()
    try:
        ifcvalidate.validate(model, logger)
    except Exception as exc:
        raise _rejected(
            "schema_validation_failed",
            "IfcOpenShell schema validation could not complete.",
            {"phase": phase, "exception": type(exc).__name__, "message": str(exc)[:300]},
        ) from exc
    errors = [statement for statement in logger.statements if statement.get("level") == "error"]
    if errors:
        raise _rejected(
            f"{phase}_schema_invalid",
            "IfcOpenShell schema validation reported errors.",
            {
                "phase": phase,
                "errors": [
                    {
                        "message": str(statement.get("message", ""))[:500],
                        "attribute": statement.get("attribute"),
                    }
                    for statement in errors[:MAX_ERROR_RECORDS]
                ],
                "errorCount": len(errors),
            },
        )
    return True


def _expected_after(before: dict[str, Any], resolved: list[ResolvedOperation]) -> dict[str, Any]:
    edits: dict[str, list[ResolvedOperation]] = {}
    for item in resolved:
        edits.setdefault(item.element_id, []).append(item)

    # Copy only element/property records that are actually edited so large
    # tessellation arrays are shared instead of duplicated in memory.
    expected = dict(before)
    elements = []
    for element in before["elements"]:
        element_edits = edits.get(element["globalId"])
        if not element_edits:
            elements.append(element)
            continue
        clone = dict(element)
        property_sets = None
        for item in element_edits:
            if item.kind == "setElementAttribute":
                clone[ATTRIBUTE_FIELDS[item.attribute or ""]] = item.value
                continue
            if property_sets is None:
                property_sets = [
                    {**pset, "properties": [dict(prop) for prop in pset["properties"]]}
                    for pset in element["propertySets"]
                ]
                clone["propertySets"] = property_sets
            property_set = next(
                (pset for pset in property_sets if pset["globalId"] == item.property_set_id),
                None,
            )
            if property_set is None:
                raise _rejected("internal_error", "Resolved property set is missing from the parser view.")
            prop = next(
                (candidate for candidate in property_set["properties"] if candidate["name"] == item.property_name),
                None,
            )
            if prop is None:
                raise _rejected("internal_error", "Resolved property is missing from the parser view.")
            prop["value"] = item.value
        elements.append(clone)
    expected["elements"] = elements
    return expected


def _diff_summary(expected: dict[str, Any], actual: dict[str, Any]) -> list[str]:
    paths: list[str] = []

    def add(path: str) -> None:
        if len(paths) < MAX_ERROR_RECORDS and path not in paths:
            paths.append(path)

    for key in sorted(set(expected) | set(actual)):
        if expected.get(key) == actual.get(key):
            continue
        if key == "elements" and isinstance(expected.get(key), list) and isinstance(actual.get(key), list):
            expected_elements = {item["globalId"]: item for item in expected[key]}
            actual_elements = {item["globalId"]: item for item in actual[key]}
            if set(expected_elements) != set(actual_elements):
                add("elements.globalId")
            for global_id in sorted(set(expected_elements) & set(actual_elements)):
                left = expected_elements[global_id]
                right = actual_elements[global_id]
                for field_name in (
                    "ifcClass",
                    "name",
                    "description",
                    "objectType",
                    "predefinedType",
                    "tag",
                    "containerGlobalId",
                    "spatialPath",
                    "tessellation",
                    "propertySets",
                    "quantities",
                    "typeObject",
                ):
                    if left.get(field_name) != right.get(field_name):
                        add(f"elements[{global_id}].{field_name}")
        else:
            add(key)
    return paths


def _compare_preservation(
    before: dict[str, Any],
    after: dict[str, Any],
    expected: dict[str, Any],
    source_snapshot: dict[int, dict[str, Any]],
    edited_snapshot: dict[int, dict[str, Any]],
    skipped: dict[int, set[str]],
) -> dict[str, bool]:
    if before["spatial"] != after["spatial"]:
        raise _rejected(
            "spatial_changed",
            "The edited IFC changed spatial identities or assignments.",
        )
    before_geometry = {element["globalId"]: element["tessellation"] for element in before["elements"]}
    after_geometry = {element["globalId"]: element["tessellation"] for element in after["elements"]}
    if set(before_geometry) != set(after_geometry):
        raise _rejected(
            "element_set_changed",
            "The edited IFC changed the set of parsed elements.",
            {
                "added": sorted(set(after_geometry) - set(before_geometry))[:MAX_ERROR_RECORDS],
                "removed": sorted(set(before_geometry) - set(after_geometry))[:MAX_ERROR_RECORDS],
            },
        )
    changed_geometry = [
        global_id
        for global_id in before_geometry
        if before_geometry[global_id] != after_geometry[global_id]
    ]
    if changed_geometry:
        raise _rejected(
            "geometry_changed",
            "The edited IFC changed actual element tessellation.",
            {"globalIds": changed_geometry[:MAX_ERROR_RECORDS]},
        )
    before_elements = {element["globalId"]: element for element in before["elements"]}
    after_elements = {element["globalId"]: element for element in after["elements"]}
    for global_id, before_element in before_elements.items():
        after_element = after_elements[global_id]
        if before_element["ifcClass"] != after_element["ifcClass"]:
            raise _rejected(
                "element_class_changed",
                "The edited IFC changed an element IFC class.",
                {"globalId": global_id},
            )
        if (
            before_element["containerGlobalId"] != after_element["containerGlobalId"]
            or before_element["spatialPath"] != after_element["spatialPath"]
        ):
            raise _rejected(
                "spatial_assignment_changed",
                "The edited IFC changed an element spatial assignment.",
                {"globalId": global_id},
            )

    if expected != after:
        raise _rejected(
            "semantic_changed",
            "The edited IFC changed semantics outside the requested operations.",
            {"differences": _diff_summary(expected, after)},
        )

    source_ids = set(source_snapshot)
    edited_ids = set(edited_snapshot)
    if source_ids != edited_ids:
        raise _rejected(
            "entity_ids_changed",
            "The edited IFC did not preserve original STEP instance ids.",
            {
                "missing": sorted(source_ids - edited_ids)[:MAX_ERROR_RECORDS],
                "added": sorted(edited_ids - source_ids)[:MAX_ERROR_RECORDS],
            },
        )
    for instance_id in sorted(source_ids):
        source_entity = source_snapshot[instance_id]
        edited_entity = edited_snapshot[instance_id]
        if source_entity["type"] != edited_entity["type"]:
            raise _rejected(
                "entity_type_changed",
                "The edited IFC changed an entity type.",
                {"instanceId": instance_id},
            )
        for attribute, value in source_entity["attributes"].items():
            if attribute in skipped.get(instance_id, set()):
                continue
            if edited_entity["attributes"].get(attribute) != value:
                raise _rejected(
                    "entity_attribute_changed",
                    "The edited IFC changed an entity attribute outside the requested operations.",
                    {
                        "instanceId": instance_id,
                        "ifcClass": source_entity["type"],
                        "attribute": attribute,
                    },
                )

    return {
        "entityIdsUnchanged": True,
        "entityAttributesUnchanged": True,
        "tessellationUnchanged": True,
        "spatialUnchanged": True,
        "semanticUnchanged": True,
    }


def _operation_records(resolved: list[ResolvedOperation]) -> list[dict[str, Any]]:
    records = []
    for item in resolved:
        if item.kind == "setElementAttribute":
            records.append(
                {
                    "kind": item.kind,
                    "globalId": item.element_id,
                    "ifcClass": item.element_class,
                    "attribute": item.attribute,
                    "previous": _text_value(item.previous),
                    "value": item.value,
                }
            )
        else:
            records.append(
                {
                    "kind": item.kind,
                    "globalId": item.element_id,
                    "ifcClass": item.element_class,
                    "propertySetGlobalId": item.property_set_id,
                    "propertySetName": item.property_set_name,
                    "property": item.property_name,
                    "valueType": item.property_type,
                    "previous": item.previous,
                    "value": item.value,
                }
            )
    return records


def edit_bytes(source: bytes, operations: list[dict[str, Any]], source_sha256: str | None = None) -> dict[str, Any]:
    """Edit one IFC4 STEP byte string and return the versioned response payload."""
    if not isinstance(source, bytes):
        raise _rejected("invalid_source", "Source IFC must be bytes.")
    if not source:
        raise _rejected("empty_input", "No IFC source bytes were provided.")
    if len(source) > MAX_SOURCE_BYTES:
        raise _rejected(
            "source_too_large",
            f"Source IFC exceeds the {MAX_SOURCE_BYTES} byte limit.",
            {"bytes": len(source), "maxBytes": MAX_SOURCE_BYTES},
        )
    source_digest = _sha256(source)
    if source_sha256 is not None and source_sha256.lower() != source_digest:
        raise _rejected(
            "source_digest_mismatch",
            "The declared source SHA-256 does not match the decoded source bytes.",
            {
                "declared": source_sha256.lower(),
                "actual": source_digest,
            },
        )
    if not isinstance(operations, list) or not operations:
        raise _rejected("invalid_request", "operations must be a non-empty array.")
    if len(operations) > MAX_OPERATIONS:
        raise _rejected(
            "limit_exceeded",
            f"The editor accepts at most {MAX_OPERATIONS} operations.",
            {"operations": len(operations), "maxOperations": MAX_OPERATIONS},
        )

    try:
        before = ifc_parser.parse_bytes(source)
        ifcopenshell = ifc_parser._load_ifcopenshell()
    except ifc_parser.ParseFailure as failure:
        raise _from_parser_failure(failure) from failure

    try:
        import ifcopenshell.validate as ifcvalidate
    except Exception:
        ifcvalidate = None

    prepared = source[3:] if source.startswith(b"\xef\xbb\xbf") else source
    try:
        text = prepared.decode("utf-8")
        model = ifcopenshell.file.from_string(text)
    except Exception as exc:
        raise _rejected(
            "invalid_source",
            "IfcOpenShell could not load the source IFC.",
            {"exception": type(exc).__name__, "message": str(exc)[:300]},
        ) from exc

    schema_name = getattr(model, "schema", None)
    if not isinstance(schema_name, str) or not schema_name.startswith("IFC4"):
        raise _unsupported(
            "unsupported_schema",
            "Only IFC4-family models can be edited.",
            {"schema": schema_name},
        )
    try:
        schema = ifcopenshell.ifcopenshell_wrapper.schema_by_name(model.schema)
    except Exception as exc:
        raise _unsupported(
            "unsupported_schema",
            "IfcOpenShell could not load the source IFC schema.",
            {"schema": schema_name, "exception": type(exc).__name__},
        ) from exc
    schema_validated = _validate_schema(ifcvalidate, model, "source")
    source_snapshot = _entity_snapshot(model, schema)

    resolved = _resolve_operations(model, before, operations, schema)
    _apply_operations(model, resolved)

    try:
        edited_text = model.to_string()
    except Exception as exc:
        raise _rejected(
            "serialization_error",
            "IfcOpenShell could not serialize the edited IFC.",
            {"exception": type(exc).__name__, "message": str(exc)[:300]},
        ) from exc
    if not isinstance(edited_text, str) or not edited_text:
        raise _rejected("serialization_error", "IfcOpenShell returned no edited IFC text.")
    edited_bytes = edited_text.encode("utf-8")
    if len(edited_bytes) > MAX_EDITED_BYTES:
        raise _rejected(
            "limit_exceeded",
            f"Edited IFC exceeds the {MAX_EDITED_BYTES} byte limit.",
            {"bytes": len(edited_bytes), "maxBytes": MAX_EDITED_BYTES},
        )

    try:
        after = ifc_parser.parse_bytes(edited_bytes)
    except ifc_parser.ParseFailure as failure:
        raise _rejected(
            "edited_output_invalid",
            "The edited IFC failed parser revalidation.",
            {
                "code": failure.code,
                "message": failure.message,
                "details": failure.details,
            },
        ) from failure
    try:
        edited_model = ifcopenshell.file.from_string(edited_text)
    except Exception as exc:
        raise _rejected(
            "edited_output_invalid",
            "The edited IFC could not be reopened with IfcOpenShell.",
            {"exception": type(exc).__name__, "message": str(exc)[:300]},
        ) from exc

    schema_validated = _validate_schema(ifcvalidate, edited_model, "edited") and schema_validated
    edited_schema = ifcopenshell.ifcopenshell_wrapper.schema_by_name(edited_model.schema)
    edited_snapshot = _entity_snapshot(edited_model, edited_schema)
    skipped = resolved[0].skipped_attributes if resolved else {}
    preservation = _compare_preservation(
        before,
        after,
        _expected_after(before, resolved),
        source_snapshot,
        edited_snapshot,
        skipped,
    )
    preservation["parserRevalidated"] = True
    preservation["schemaValidated"] = schema_validated

    geometry_digest = _json_digest(
        {element["globalId"]: element["tessellation"] for element in after["elements"]}
    )
    spatial_digest = _json_digest(after["spatial"])
    edited_digest = _sha256(edited_bytes)
    if edited_digest != _sha256(edited_text.encode("utf-8")):
        raise _rejected("serialization_error", "Edited IFC bytes are not stable.")

    return {
        "format": FORMAT,
        "version": VERSION,
        "ok": True,
        "outcome": "edited",
        "source": {
            "sha256": source_digest,
            "bytes": len(source),
            "schema": before["source"]["schema"],
        },
        "edited": {
            "ifcBase64": base64.b64encode(edited_bytes).decode("ascii"),
            "sha256": edited_digest,
            "bytes": len(edited_bytes),
            "schema": after["source"]["schema"],
        },
        "output": after["output"],
        "operations": _operation_records(resolved),
        "counts": after["counts"],
        "editedElementIds": sorted({item.element_id for item in resolved}),
        "preservation": preservation,
        "digests": {
            "tessellationSha256": geometry_digest,
            "spatialSha256": spatial_digest,
        },
    }


def _failure_payload(failure: EditFailure) -> dict[str, Any]:
    payload: dict[str, Any] = {
        "format": FORMAT,
        "version": VERSION,
        "ok": False,
        "outcome": failure.outcome,
        "error": {"code": failure.code, "message": failure.message},
    }
    if failure.details is not None:
        payload["error"]["details"] = failure.details
    return payload


def encode_result(payload: dict[str, Any]) -> str:
    text = json.dumps(payload, ensure_ascii=False, separators=(",", ":"), allow_nan=False)
    if len(text.encode("utf-8")) > MAX_OUTPUT_BYTES:
        raise _rejected(
            "limit_exceeded",
            f"JSON output exceeds the {MAX_OUTPUT_BYTES} byte limit.",
        )
    return text + "\n"


def _read_stdin() -> bytes:
    data = sys.stdin.buffer.read(MAX_REQUEST_BYTES + 1)
    if len(data) > MAX_REQUEST_BYTES:
        raise _rejected(
            "request_too_large",
            f"The editor request exceeds the {MAX_REQUEST_BYTES} byte limit.",
            {"maxBytes": MAX_REQUEST_BYTES},
        )
    return data


def _write(payload: dict[str, Any]) -> None:
    sys.stdout.write(encode_result(payload))
    sys.stdout.flush()


def _version_payload() -> dict[str, Any]:
    try:
        import ifcopenshell

        version = getattr(ifcopenshell, "version", None)
    except Exception:
        version = None
    return {
        "format": FORMAT,
        "version": VERSION,
        "ok": True,
        "outcome": "version",
        "requestFormat": REQUEST_FORMAT,
        "ifcopenshell": version,
    }


HELP = f"""modra-ifc-editor {VERSION}

Reads one versioned JSON envelope from stdin, edits an IFC4-family STEP file in
memory with IfcOpenShell, and writes the exact edited IFC and metadata as
versioned JSON to stdout. It accepts no file paths and runs no shell commands.

Usage:
  python ifc_editor.py < request.json
  python ifc_editor.py --version
  python ifc_editor.py --help

Request:
  {{"format":"{REQUEST_FORMAT}","version":{VERSION},
   "source":{{"base64":"...","sha256":"optional 64 hex"}},
   "operations":[
     {{"kind":"setElementAttribute","globalId":"...","attribute":"Name","value":"..."}},
     {{"kind":"setElementProperty","globalId":"...","propertySetGlobalId":"...",
       "property":"...","valueType":"IfcReal","value":1.5}}
   ]}}

Only Name, Description and Tag attributes and existing element-specific
IfcPropertySingleValue scalar properties are editable. Shared property sets,
type-object property sets, ambiguous lookups, property units, non-scalar values
and value type changes are rejected. The source is never mutated and the edited
bytes are returned only after parser and schema revalidation.

Exit codes:
  {EXIT_OK} edited
  {EXIT_REJECTED} rejected
  {EXIT_UNSUPPORTED} unsupported
"""


def main(argv: list[str] | None = None) -> int:
    args = list(sys.argv[1:] if argv is None else argv)
    if args in (["-h"], ["--help"]):
        sys.stdout.write(HELP)
        return EXIT_OK
    if args == ["--version"]:
        _write(_version_payload())
        return EXIT_OK
    if args:
        _write(
            _failure_payload(
                _rejected(
                    "invalid_arguments",
                    "This CLI reads a JSON envelope from stdin; file path arguments are not accepted.",
                )
            )
        )
        return EXIT_REJECTED

    try:
        request = _parse_request(_read_stdin())
        source, source_sha256 = _decode_source(request.get("source"))
        operations = _operations(request)
        payload = edit_bytes(source, operations, source_sha256)
    except EditFailure as failure:
        _write(_failure_payload(failure))
        return EXIT_UNSUPPORTED if failure.outcome == "unsupported" else EXIT_REJECTED
    except Exception as exc:
        _write(
            _failure_payload(
                _rejected(
                    "internal_error",
                    "The IFC editor encountered an unexpected error.",
                    {"exception": type(exc).__name__, "message": str(exc)[:500]},
                )
            )
        )
        return EXIT_REJECTED

    try:
        _write(payload)
    except EditFailure as failure:
        _write(_failure_payload(failure))
        return EXIT_REJECTED
    except Exception as exc:
        _write(
            _failure_payload(
                _rejected(
                    "serialization_error",
                    "The IFC editor could not serialize its result.",
                    {"exception": type(exc).__name__, "message": str(exc)[:500]},
                )
            )
        )
        return EXIT_REJECTED
    return EXIT_OK


if __name__ == "__main__":
    raise SystemExit(main())
