import { parseAnafHeader } from "./anafHeader";
/**
 * @file Strict ANAF upload acknowledgement classification.
 * @remarks An HTTP success or nested error message does not prove a definitive
 * rejection. Do not retry an unverified upload without reconciliation.
 */

/** A verified upload index, or an inconclusive provider response. */
export type AnafUploadAcknowledgement =
  | { readonly kind: "accepted"; readonly uploadIndex: string }
  | { readonly kind: "unverified"; readonly reason: string };

/**
 * Interprets a bounded ANAF XML response based on its official root metadata.
 * @param xml - Exact XML response from the authenticated ANAF upload endpoint.
 * @returns Accepted only if ExecutionStatus is zero and one upload index exists.
 */
export function parseAnafUploadAcknowledgement(xml: string): AnafUploadAcknowledgement {
  const header=parseAnafHeader(xml);
  if(!header)return {kind:"unverified",reason:"invalid_xml_envelope"};
  if(header.ExecutionStatus!=="0"||Object.hasOwn(header,"errorMessage"))return {kind:"unverified",reason:"unconfirmed_execution_status"};
  const index=header.index_incarcare;
  if(typeof index!=="string"||!/^[0-9]{1,32}$/.test(index))return {kind:"unverified",reason:"invalid_or_missing_upload_index"};
  return { kind: "accepted", uploadIndex: index };
}
