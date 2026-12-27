import { 
    ExpandedNodeId,
    NodeId,
    StatusCode,
    StatusCodes,
} from 'node-opcua'
import { log } from './config'

export const isStatusCodeGoodish = function (st: StatusCode): boolean {
    switch (st.value) {
        case StatusCodes.Good.value:
        case StatusCodes.GoodCompletesAsynchronously.value:
        case StatusCodes.GoodClamped.value:
        case StatusCodes.GoodOverload.value:
        case StatusCodes.GoodLocalOverride.value:
        case StatusCodes.UncertainInitialValue.value:
        case StatusCodes.UncertainLastUsableValue.value:
        case StatusCodes.UncertainSubstituteValue.value:
            return true
        default:
            /*
             * debug, not console.log: several Uncertain codes are normal operational answers, and
             * at fleet scale the old default-branch log fired for every single one.
             */
            log.debug(`OPC-UA-Client: Unexpected StatusCode received '${st.toString()}'`)
            return false
    }
}

const identifierTypes = new Map()
identifierTypes.set(1, 'i')
identifierTypes.set(2, 's')
identifierTypes.set(3, 'g')
identifierTypes.set(4, 'b')

export const makeNodeIdStringFromExpandedNodeId = function (enid: ExpandedNodeId | NodeId): string {
    // assert(enid.namespace != undefined, "makeNodeIdStringFromExpandedNodeId -> no namespace in ExpandedNodeId")
    // assert(enid.identifierType, "makeNodeIdStringFromExpandedNodeId -> no identifierType in ExpandedNodeId")
    // assert(enid.value, "makeNodeIdStringFromExpandedNodeId -> no value in ExpandedNodeId")
    return `ns=${enid.namespace};${identifierTypes.get(enid.identifierType)}=${enid.value}`

}