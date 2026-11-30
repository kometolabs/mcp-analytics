"""Regenerate otlp-protobuf.json with Google's independent protobuf runtime.

Requires Python protobuf (fixture generation only; JS tests need no Python).
The minimal descriptor below follows the official field numbers/types from:
https://github.com/open-telemetry/opentelemetry-proto/blob/main/opentelemetry/proto/logs/v1/logs.proto
https://github.com/open-telemetry/opentelemetry-proto/blob/main/opentelemetry/proto/common/v1/common.proto
https://github.com/open-telemetry/opentelemetry-proto/blob/main/opentelemetry/proto/collector/logs/v1/logs_service.proto
"""
import calendar
import datetime
import json
from pathlib import Path
from google.protobuf import descriptor_pb2, descriptor_pool, message_factory

fd = descriptor_pb2.FileDescriptorProto(name="otlp_fixture.proto", package="fixture", syntax="proto3")


def message(name, fields):
    msg = fd.message_type.add(name=name)
    for name, number, kind, repeated, nested in fields:
        field = msg.field.add(name=name, number=number, type=kind,
                              label=3 if repeated else 1)
        if nested:
            field.type_name = ".fixture." + nested
    return msg


F = descriptor_pb2.FieldDescriptorProto
any_value = message("AnyValue", [
    ("string_value", 1, F.TYPE_STRING, False, None),
    ("int_value", 3, F.TYPE_INT64, False, None),
    ("double_value", 4, F.TYPE_DOUBLE, False, None),
])
any_value.oneof_decl.add(name="value")
for field in any_value.field:
    field.oneof_index = 0
message("KeyValue", [("key", 1, F.TYPE_STRING, False, None),
                     ("value", 2, F.TYPE_MESSAGE, False, "AnyValue")])
message("Resource", [("attributes", 1, F.TYPE_MESSAGE, True, "KeyValue")])
message("InstrumentationScope", [("name", 1, F.TYPE_STRING, False, None),
                                  ("version", 2, F.TYPE_STRING, False, None),
                                  ("attributes", 3, F.TYPE_MESSAGE, True, "KeyValue")])
message("LogRecord", [("time_unix_nano", 1, F.TYPE_FIXED64, False, None),
                       ("body", 5, F.TYPE_MESSAGE, False, "AnyValue"),
                       ("attributes", 6, F.TYPE_MESSAGE, True, "KeyValue"),
                       ("flags", 8, F.TYPE_FIXED32, False, None),
                       ("trace_id", 9, F.TYPE_BYTES, False, None),
                       ("span_id", 10, F.TYPE_BYTES, False, None),
                       ("event_name", 12, F.TYPE_STRING, False, None)])
message("ScopeLogs", [("scope", 1, F.TYPE_MESSAGE, False, "InstrumentationScope"),
                       ("log_records", 2, F.TYPE_MESSAGE, True, "LogRecord")])
message("ResourceLogs", [("resource", 1, F.TYPE_MESSAGE, False, "Resource"),
                          ("scope_logs", 2, F.TYPE_MESSAGE, True, "ScopeLogs")])
message("ExportLogsServiceRequest", [("resource_logs", 1, F.TYPE_MESSAGE, True, "ResourceLogs")])
pool = descriptor_pool.DescriptorPool()
pool.Add(fd)
Request = message_factory.GetMessageClass(pool.FindMessageTypeByName("fixture.ExportLogsServiceRequest"))

mapping = [
    ("mcp_analytics.schema.version", "schemaVersion"),
    ("mcp_analytics.event.id", "eventId"),
    ("mcp_analytics.project.id", "projectId"),
    ("mcp_analytics.server.id", "serverId"),
    ("mcp_analytics.environment", "environment"),
    ("gen_ai.tool.name", "toolName"),
    ("mcp_analytics.outcome", "outcome"),
    ("mcp_analytics.duration_ms", "durationMs"),
    ("mcp_analytics.user.hash", "subjectHash"),
    ("mcp_analytics.identity.key_version", "identityKeyVersion"),
    ("mcp_analytics.subject.type", "subjectType"),
    ("mcp_analytics.client.application", "clientApplication"),
    ("mcp_analytics.source", "sourceTag"),
    ("mcp_analytics.operation.hash", "operationHash"),
]
base = dict(schemaVersion=1, projectId="demo", serverId="public-mcp", environment="test",
            occurredAt="2026-11-29T12:34:56.123Z")
events = [
    dict(base, eventId="12345678-1234-4234-8234-123456789001", kind="tool_call",
         toolName="create_report", outcome="ok", durationMs=12.5,
         subjectHash="a" * 64, identityKeyVersion="v1", subjectType="user",
         clientApplication="claude", sourceTag="directory", operationHash="b" * 64),
    dict(base, eventId="12345678-1234-4234-8234-123456789002", kind="authorization",
         subjectHash="a" * 64, identityKeyVersion="v1", subjectType="user"),
    dict(base, eventId="12345678-1234-4234-8234-123456789003", kind="value_completed",
         toolName="create_report", clientApplication="unknown"),
]
request = Request()
scope = request.resource_logs.add().scope_logs.add()
scope.scope.name = "@kometolabs/mcp-analytics"
for event in events:
    log = scope.log_records.add(event_name="mcp_analytics." + event["kind"])
    instant = datetime.datetime.fromisoformat(event["occurredAt"].replace("Z", "+00:00"))
    ms = calendar.timegm(instant.utctimetuple()) * 1000 + instant.microsecond // 1000
    log.time_unix_nano = ms * 1_000_000
    for wire, canonical in mapping:
        if canonical not in event:
            continue
        attribute = log.attributes.add(key=wire)
        if canonical == "schemaVersion":
            attribute.value.int_value = event[canonical]
        elif canonical == "durationMs":
            attribute.value.double_value = event[canonical]
        else:
            attribute.value.string_value = event[canonical]
minimal = request.SerializeToString(deterministic=True)
# A Collector may enrich resource/scope metadata and attach trace context. None
# of these fields should leak into the persisted canonical analytics records.
attribute = request.resource_logs[0].resource.attributes.add(key="deployment.secret")
attribute.value.string_value = "PRIVATE_RESOURCE_CANARY"
scope.scope.version = "1.0.0"
attribute = scope.scope.attributes.add(key="host.name")
attribute.value.string_value = "PRIVATE_SCOPE_CANARY"
for log in scope.log_records:
    log.body.string_value = ""
    log.flags = 1
    log.trace_id = bytes.fromhex("0123456789abcdef0123456789abcdef")
    log.span_id = bytes.fromhex("0123456789abcdef")
forwarded = request.SerializeToString(deterministic=True)
fixture = dict(generator="google.protobuf 5.29.5; official OTLP field descriptors", events=events,
               minimalHex=minimal.hex(), forwardedHex=forwarded.hex())
Path(__file__).with_name("otlp-protobuf.json").write_text(json.dumps(fixture, indent=2) + "\n")
