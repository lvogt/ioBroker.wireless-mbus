'use strict';

/** Feature flag of js-controller 8+, which keeps the used resources (ports, serial ports, ...) per host */
const USED_RESOURCES_FEATURE = 'CONTROLLER_USED_RESOURCES';

/**
 * Report a resource this instance uses to js-controller, which lists it per host and warns when it is used twice.
 * Does nothing on a js-controller without the registry.
 *
 * @param adapter the adapter instance
 * @param type the resource type
 * @param data the resource, e.g. { port: 8080, bind: '0.0.0.0' } or { port: '/dev/ttyUSB0' }
 * @returns true if js-controller registered it
 */
export async function registerUsedResource<T extends ioBroker.UsedResourceType>(
    adapter: ioBroker.Adapter,
    type: T,
    data: ioBroker.UsedResourceData<T>,
): Promise<boolean> {
    // The types are those of js-controller 8, but older ones do not have the method
    if (typeof adapter.registerUsedResource !== 'function' || !adapter.supportsFeature?.(USED_RESOURCES_FEATURE)) {
        return false;
    }
    try {
        await adapter.registerUsedResource(type, data);
        return true;
    } catch (error) {
        // Nobody can do anything about it, and it happens in normal operation:
        // the adapter may be stopped while the report is still pending
        adapter.log.debug(
            `Cannot report the used ${type} ${JSON.stringify(data)} to js-controller: ${(error as Error).message}`,
        );
        return false;
    }
}
