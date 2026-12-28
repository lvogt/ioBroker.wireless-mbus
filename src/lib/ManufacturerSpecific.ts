'use strict';

import { createManufacturerSpecificHandler, getManufacturerSpecificDescriptions } from 'wireless-mbus-parser';
import type {
    ManufacturerSpecificDataRecordHandler as Handler,
    ManufacturerSpecificFieldSpec,
} from 'wireless-mbus-parser';

export interface Report {
    manufacturer: string;
    message: string;
    error: boolean;
}

/** What readDescriptions() made of what is configured. */
export interface Descriptions {
    /** one description per manufacturer, empty if there is nothing to read */
    descriptions: Record<string, unknown>;
    /** why the configuration could not be read at all */
    error?: string;
}

export interface Result {
    handlers: Record<string, Handler>;
    reports: Report[];
    error?: string;
}

/*
 * Meters put values the standard does not describe into manufacturer specific
 * data records: a blob of a few bytes with several values packed into it. The
 * parser decodes such a blob from a description of the fields it holds - which
 * byte, which bits, and what they mean - and it takes one description per
 * manufacturer, so a meter nobody has written code for can be read as well.
 *
 * The descriptions are configured in the admin UI, which means they are
 * whatever somebody typed: a description the parser rejects is reported with
 * the message it rejected it with and left out, so that it costs the
 * descriptions of the other manufacturers nothing.
 */

/** The three letters of a device address, e.g. the ITW of ITW-12345678 */
const MANUFACTURER_PATTERN = /^[A-Z]{3}$/;

/**
 * The handler and report types are declared below rather than as JSDoc.
 */

/**
 * The descriptions as an object, whether they come as the JSON of the admin UI
 * or as the object somebody wrote into the configuration directly.
 *
 * @param configured
 * @returns the error if it is none
 */
function readDescriptions(configured: unknown): Descriptions {
    if (configured === undefined || configured === null || configured === '') {
        return { descriptions: {} };
    }

    if (typeof configured === 'string') {
        try {
            return readDescriptions(JSON.parse(configured));
        } catch (error) {
            return { descriptions: {}, error: `not valid JSON (${error instanceof Error ? error.message : error})` };
        }
    }

    if (typeof configured !== 'object' || Array.isArray(configured)) {
        return { descriptions: {}, error: 'expected one description per manufacturer, e.g. { "ITW": [ ... ] }' };
    }

    return { descriptions: configured as Record<string, unknown> };
}

/**
 * What a description holds, for somebody who wants to know whether the one
 * they typed is the one they meant.
 *
 * @param spec
 * @returns what it holds, in one line
 */
function summarize(spec: unknown[]): string {
    let layouts = 0;
    let fields = 0;

    for (const entry of spec) {
        const layout = entry as { fields?: unknown[] };
        if (layout && Array.isArray(layout.fields)) {
            layouts++;
            fields += layout.fields.length;
        }
    }

    return layouts ? `${layouts} layout(s) with ${fields} field(s)` : `${spec.length} field(s)`;
}

/**
 * Build the handlers the parser takes from the configured descriptions.
 *
 * @param configured the descriptions as configured
 * @returns the handlers, and one report per description
 */
function buildHandlers(configured: unknown): Result {
    const { descriptions, error } = readDescriptions(configured);

    if (error) {
        return { handlers: {}, reports: [], error };
    }

    const handlers: Record<string, Handler> = {};
    const reports: Report[] = [];

    for (const [manufacturer, spec] of Object.entries(descriptions)) {
        if (!MANUFACTURER_PATTERN.test(manufacturer)) {
            reports.push({
                manufacturer,
                message: 'is no manufacturer code (three capital letters) and can never match a telegram',
                error: true,
            });
            continue;
        }

        try {
            // The parser checks the description itself and says what is wrong
            // with it - a bit outside of its field, a field without a
            // description - which is exactly what its author needs to know.
            const fieldSpec = spec as ManufacturerSpecificFieldSpec[];
            handlers[manufacturer] = createManufacturerSpecificHandler(fieldSpec);
            reports.push({ manufacturer, message: summarize(fieldSpec), error: false });
        } catch (thrown) {
            reports.push({
                manufacturer,
                message: thrown instanceof Error ? thrown.message : `${thrown}`,
                error: true,
            });
        }
    }

    return { handlers, reports };
}

/**
 * Add the descriptions the parser ships to the configured ones, as a starting
 * point for somebody who wants to change or extend one of them.
 *
 * A manufacturer that is configured already is left alone, whatever its
 * description looks like: it may be half typed.
 *
 * @param descriptions the configured descriptions, as readDescriptions() returns them
 * @returns all of them, and the manufacturers that were added
 */
function addBuiltInDescriptions(descriptions: Record<string, unknown>): {
    descriptions: Record<string, unknown>;
    added: string[];
} {
    const missing = Object.entries(getManufacturerSpecificDescriptions()).filter(
        ([manufacturer]) => !Object.hasOwn(descriptions, manufacturer),
    );

    return {
        descriptions: { ...descriptions, ...Object.fromEntries(missing) },
        added: missing.map(([manufacturer]) => manufacturer),
    };
}

export { buildHandlers, readDescriptions, addBuiltInDescriptions };
