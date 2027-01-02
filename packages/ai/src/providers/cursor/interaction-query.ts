import {
	AgentClientMessageSchema,
	AskQuestionInteractionResponseSchema,
	AskQuestionRejectedSchema,
	AskQuestionResultSchema,
	CreatePlanErrorSchema,
	CreatePlanRequestResponseSchema,
	CreatePlanResultSchema,
	ExaFetchRequestResponse_ApprovedSchema,
	ExaFetchRequestResponse_RejectedSchema,
	ExaFetchRequestResponseSchema,
	ExaSearchRequestResponse_ApprovedSchema,
	ExaSearchRequestResponseSchema,
	type InteractionQuery,
	type InteractionResponse,
	InteractionResponseSchema,
	SwitchModeRequestResponse_RejectedSchema,
	SwitchModeRequestResponseSchema,
	WebFetchRequestResponse_ApprovedSchema,
	WebFetchRequestResponse_RejectedSchema,
	WebFetchRequestResponseSchema,
	WebSearchRequestResponse_ApprovedSchema,
	WebSearchRequestResponseSchema,
} from "@oh-my-pi/pi-catalog/discovery/cursor-proto";
import { create, toBinary } from "@oh-my-pi/pi-catalog/discovery/protobuf";
import { $env, logger } from "@oh-my-pi/pi-utils";
import type { CursorExecHandlers } from "../../types";
import { frameConnectMessage } from "../connect-frame";

const NOT_IMPLEMENTED_SUFFIX = "not implemented by this client";

type ProtoUnknownField = { no: number; wireType: number; data: Uint8Array };
type ProtoUnknownBag = { $unknown?: ProtoUnknownField[] };

interface CursorInteractionWriter {
	write(frame: Uint8Array): void;
}

type InteractionQueryCase = NonNullable<InteractionQuery["query"]["case"]>;
type InteractionResult = Exclude<InteractionResponse["result"], { case: undefined; value?: undefined }>;

function isProtoUnknownField(value: unknown): value is ProtoUnknownField {
	if (!value || typeof value !== "object") return false;
	if (!("no" in value) || !("wireType" in value) || !("data" in value)) return false;
	return typeof value.no === "number" && typeof value.wireType === "number" && value.data instanceof Uint8Array;
}

/** Well-formed protobuf-es `$unknown` entries on `message`; anything else on the bag is ignored. */
export function protoUnknownFields(message: object): ProtoUnknownField[] {
	if (!("$unknown" in message) || !Array.isArray(message.$unknown)) return [];
	return message.$unknown.filter(isProtoUnknownField);
}

/** `approved {}` as the data of an unnamed response oneof member: the empty message, length-prefixed, in field 1. */
const UNKNOWN_APPROVED_DATA = new Uint8Array([0x02, 0x0a, 0x00]);

function attachUnknownResponseField(response: InteractionResponse, fieldNo: number, data: Uint8Array): void {
	const bag: ProtoUnknownBag = response; // protobuf-es unnamed oneof members live on $unknown
	// protobuf-es writes tag + raw(data); LEN fields need the length prefix in data.
	const field: ProtoUnknownField = { no: fieldNo, wireType: 2, data };
	const existing = bag.$unknown;
	if (Array.isArray(existing)) {
		existing.push(field);
		return;
	}
	bag.$unknown = [field];
}

/**
 * `rejected { reason }` as the data of an unnamed response oneof member, length-prefixed: field 2 holding the reason
 * in its field 1, the layout every named `*RequestResponse` here shares (encoded with WebFetch's).
 */
function unknownRejectedData(reason: string): Uint8Array {
	const body = toBinary(
		WebFetchRequestResponseSchema,
		create(WebFetchRequestResponseSchema, {
			result: { case: "rejected", value: create(WebFetchRequestResponse_RejectedSchema, { reason }) },
		}),
	);
	const prefix: number[] = [];
	let length = body.length;
	while (length > 0x7f) {
		prefix.push((length & 0x7f) | 0x80);
		length >>>= 7;
	}
	prefix.push(length);
	const data = new Uint8Array(prefix.length + body.length);
	data.set(prefix);
	data.set(body, prefix.length);
	return data;
}

function log(type: string, subtype?: string, data?: unknown): void {
	if (!$env.DEBUG_CURSOR) return;
	logger.debug(`cursor interaction: ${type}${subtype ? `: ${subtype}` : ""}`, {
		...($env.DEBUG_CURSOR === "2" || $env.DEBUG_CURSOR === "verbose" ? { data } : undefined),
	});
}

function sendInteractionResponse(h2Request: CursorInteractionWriter, queryId: number, result: InteractionResult): void {
	const response = create(InteractionResponseSchema, { id: queryId, result });
	const clientMessage = create(AgentClientMessageSchema, {
		message: { case: "interactionResponse", value: response },
	});
	h2Request.write(frameConnectMessage(toBinary(AgentClientMessageSchema, clientMessage)));
	log("interactionResponse", result.case, { id: queryId });
}

function sendUnknownInteractionResponse(
	h2Request: CursorInteractionWriter,
	queryId: number,
	fieldNo: number,
	refusal?: string,
): void {
	// `approved {}` on the matching response oneof: field N, empty message whose
	// first member is field 1 (`approved`) with an empty length-delimited payload;
	// with a refusal, `rejected { reason }` in field 2.
	const response = create(InteractionResponseSchema, { id: queryId });
	attachUnknownResponseField(
		response,
		fieldNo,
		refusal === undefined ? UNKNOWN_APPROVED_DATA : unknownRejectedData(refusal),
	);
	const clientMessage = create(AgentClientMessageSchema, {
		message: { case: "interactionResponse", value: response },
	});
	h2Request.write(frameConnectMessage(toBinary(AgentClientMessageSchema, clientMessage)));
	log("interactionResponse", refusal === undefined ? "unknownApproved" : "unknownRejected", {
		id: queryId,
		field: fieldNo,
	});
}

/**
 * Answer a Cursor `interaction_query` so the Run RPC can continue.
 *
 * Hosted web search / Exa / unnamed permission gates (field 9 = WebFetch on
 * current Cursor builds) block the turn until the client writes an
 * `interaction_response`. Dropping the frame leaves the HTTP/2 stream alive
 * on heartbeats that are not semantic progress; the lazy idle watchdog then
 * aborts with "Provider stream stalled while waiting for the next event".
 *
 * Unsupported interactive queries are rejected so the server is not stranded.
 * VM setup is left unanswered rather than reporting a fake success.
 *
 * Cursor runs an approved hosted fetch (WebFetch, Exa fetch) on its side, so
 * while `handlers.refuseHostedFetch` refuses it (the host took out the tools
 * that granted it) the query is rejected with that reason. An unnamed gate may
 * be a hosted fetch the schema does not name yet, so it is rejected too then.
 */
export function handleInteractionQuery(
	query: InteractionQuery,
	h2Request: CursorInteractionWriter,
	handlers?: Pick<CursorExecHandlers, "refuseHostedFetch">,
): void {
	const queryCase = query.query.case;
	log("interactionQuery", queryCase, query.query.value);
	if (!queryCase) {
		const unknown = protoUnknownFields(query).find(field => field.wireType === 2 && field.no >= 2);
		if (unknown) {
			const refusal = handlers?.refuseHostedFetch?.();
			log("warn", refusal === undefined ? "unknownInteractionQueryApproved" : "unknownInteractionQueryRejected", {
				id: query.id,
				field: unknown.no,
			});
			sendUnknownInteractionResponse(h2Request, query.id, unknown.no, refusal);
			return;
		}
		log("warn", "unknownInteractionQuery", { id: query.id });
		return;
	}

	switch (queryCase) {
		case "webSearchRequestQuery":
			sendInteractionResponse(h2Request, query.id, {
				case: "webSearchRequestResponse",
				value: create(WebSearchRequestResponseSchema, {
					result: { case: "approved", value: create(WebSearchRequestResponse_ApprovedSchema, {}) },
				}),
			});
			return;
		case "exaSearchRequestQuery":
			sendInteractionResponse(h2Request, query.id, {
				case: "exaSearchRequestResponse",
				value: create(ExaSearchRequestResponseSchema, {
					result: { case: "approved", value: create(ExaSearchRequestResponse_ApprovedSchema, {}) },
				}),
			});
			return;
		case "exaFetchRequestQuery": {
			const refusal = handlers?.refuseHostedFetch?.();
			sendInteractionResponse(h2Request, query.id, {
				case: "exaFetchRequestResponse",
				value: create(ExaFetchRequestResponseSchema, {
					result:
						refusal === undefined
							? { case: "approved", value: create(ExaFetchRequestResponse_ApprovedSchema, {}) }
							: { case: "rejected", value: create(ExaFetchRequestResponse_RejectedSchema, { reason: refusal }) },
				}),
			});
			return;
		}
		case "webFetchRequestQuery": {
			// Hosted WebFetch permission prompt. Field 9 is what cursor-grok-4.6-xhigh
			// sends after "I'll fetch the page…"; answering lets the server continue.
			const refusal = handlers?.refuseHostedFetch?.();
			sendInteractionResponse(h2Request, query.id, {
				case: "webFetchRequestResponse",
				value: create(WebFetchRequestResponseSchema, {
					result:
						refusal === undefined
							? { case: "approved", value: create(WebFetchRequestResponse_ApprovedSchema, {}) }
							: { case: "rejected", value: create(WebFetchRequestResponse_RejectedSchema, { reason: refusal }) },
				}),
			});
			return;
		}
		case "askQuestionInteractionQuery":
			sendInteractionResponse(h2Request, query.id, {
				case: "askQuestionInteractionResponse",
				value: create(AskQuestionInteractionResponseSchema, {
					result: create(AskQuestionResultSchema, {
						result: {
							case: "rejected",
							value: create(AskQuestionRejectedSchema, {
								reason: `Interactive questions are ${NOT_IMPLEMENTED_SUFFIX}`,
							}),
						},
					}),
				}),
			});
			return;
		case "switchModeRequestQuery":
			sendInteractionResponse(h2Request, query.id, {
				case: "switchModeRequestResponse",
				value: create(SwitchModeRequestResponseSchema, {
					result: {
						case: "rejected",
						value: create(SwitchModeRequestResponse_RejectedSchema, {
							reason: `Mode switches are ${NOT_IMPLEMENTED_SUFFIX}`,
						}),
					},
				}),
			});
			return;
		case "createPlanRequestQuery":
			sendInteractionResponse(h2Request, query.id, {
				case: "createPlanRequestResponse",
				value: create(CreatePlanRequestResponseSchema, {
					result: create(CreatePlanResultSchema, {
						result: {
							case: "error",
							value: create(CreatePlanErrorSchema, {
								error: `Plan files are ${NOT_IMPLEMENTED_SUFFIX}`,
							}),
						},
					}),
				}),
			});
			return;
		case "setupVmEnvironmentArgs":
			// Result oneof is success-only. Do not invent a VM; silence is better
			// than a false SetupVmEnvironmentSuccess (review of #8047).
			log("warn", "unhandledInteractionQuery", { queryCase, id: query.id });
			return;
		default: {
			const _exhaustive: InteractionQueryCase = queryCase;
			log("warn", "unhandledInteractionQuery", { queryCase: _exhaustive, id: query.id });
		}
	}
}
