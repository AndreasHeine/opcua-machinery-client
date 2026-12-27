import { config, log } from "./config";
import { OpcUaDeviceProxyClass } from "./ua-device";
import { startHttpServer } from "./http-server";

const UaDevice = new OpcUaDeviceProxyClass(config.endpoint, config.userIdentity)
const httpServer = startHttpServer(() => UaDevice.summery, config.port)

;(async () => {
    let shuttingDown = false
    function shutdown() {
        if (shuttingDown) {
            log.warn(`OPC UA Client: shutdown already in progress - ignoring`)
            return
        }
        shuttingDown = true
        log.info(`OPC UA Client: shutdown requested`)
        /*
         * disconnect() awaits network round-trips (subscription terminate, session close) and could
         * hang forever against a dead server - force an exit after 5s so Ctrl-C always eventually
         * works. unref() keeps the fallback from holding the loop open on its own.
         */
        const forceExit = setTimeout(() => {
            log.warn(`OPC UA Client: shutdown timed out - forcing exit`)
            process.exit(0)
        }, 5000)
        forceExit.unref()
        /*
         * A disconnect rejection must not become an unhandled rejection (the handler below would
         * exit(1) instead of the intended path) - log it and still close the HTTP server.
         * Exit only inside the close callback: process.exit() right after close() was initiated
         * raced the graceful close and the "shutdown completed" log usually never printed.
         */
        UaDevice.disconnect()
            .catch((error) => log.error(`OPC UA Client: disconnect failed: ${(error as Error).stack ?? error}`))
            .then(() => {
                httpServer.close(() => {
                    log.warn('HTTP Server: shutdown completed')
                    clearTimeout(forceExit)
                    process.exit(0)
                })
                log.warn('OPC-UA-Client: shutdown completed')
            })
    }

    try {
        process.on('SIGINT', shutdown)
        process.on('SIGTERM', shutdown)
        log.info(`OPC-UA-Client: initializing... endpoint='${config.endpoint}'`)
        await UaDevice.initialize()
    } catch (error: any) {
        log.error(`OPC-UA-Client: error '${(error as Error).name}' message '${(error as Error).message}'`)
        process.exit(-1)
    }
})()

;
[
    "uncaughtException",
    "unhandledRejection"
].forEach(event => {
    process.on(event, (...args: any[]) => {
        /* neutral wording for a reference demo; console.error prints Error stacks from args */
        log.error(`OPC-UA-Client: fatal '${event}' - exiting`, args)
        process.exit(1)
    })
})
