import { BuiltinSkillError } from "../../skills/builtin-skills";

import { ProtocolError, ProtocolErrorCode } from "@modelcontextprotocol/server";

import { ServiceError } from "../../api-service";

export const resourceAction=async<T>(action:()=>Promise<T>):Promise<T>=> {
      try{return await action();}catch(error){
        if(error instanceof BuiltinSkillError)throw new ProtocolError(ProtocolErrorCode.InvalidParams,error.message);
        if(error instanceof ServiceError)throw new ProtocolError(ProtocolErrorCode.InvalidParams,`${error.code}: ${error.message}`);
        throw error;
      }
    };
