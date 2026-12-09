import { execFileSync } from "node:child_process";
import { createPublicKey, generateKeyPairSync, sign } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export async function manageDevice([cmd, directory, address, user, nonce]: string[]) {
    if (!directory || !path.isAbsolute(directory)) throw Error("请指定设备专用目录的绝对路径");
    const keyFile = path.join(directory, "device.pem");
    if (cmd === "device-key") {
        // Refuse an existing directory. Set its ACL before any private material is written.
        fs.mkdirSync(directory, { mode: 0o700 });
        if (process.platform === "win32") {
            const sid = execFileSync("whoami.exe", ["/user","/fo","csv","/nh"], { encoding:"utf8",windowsHide:true }).match(/S-1-[0-9-]+/)?.[0];
            if (!sid) throw Error("无法核对当前用户 SID");
            execFileSync("icacls.exe",[directory,"/inheritance:r","/grant:r",`*${sid}:(OI)(CI)F`],{windowsHide:true,stdio:"pipe"});
        }
        const { privateKey, publicKey } = generateKeyPairSync("ed25519");
        fs.writeFileSync(keyFile, privateKey.export({type:"pkcs8",format:"pem"}), { flag:"wx", mode:0o600 });
        console.log(JSON.stringify({ publicKey:publicKey.export({format:"jwk"}).x }));
        return;
    }
    if (!user || !Number.isSafeInteger(Number(user)) || !nonce || !/^[a-zA-Z0-9_-]{43}$/.test(nonce)) throw Error("需提供已核验的用户 ID 和一次性登记挑战");
    const issuer = new URL(address);
    if (issuer.origin !== address || (issuer.protocol !== "https:" && !(issuer.protocol==="http:" && ["127.0.0.1","[::1]"].includes(issuer.hostname)))) throw Error("控制面地址无效");
    const key = fs.readFileSync(keyFile), userId = Number(user);
    const publicKey = createPublicKey(key).export({format:"jwk"}).x;
    const signature = sign(null, Buffer.from(JSON.stringify(["movra-device-enrollment-v1",userId,nonce,publicKey])), key).toString("base64url");
    const response = await fetch(address + "/api/agent-devices/confirm", { method:"POST", redirect:"error", headers:{"content-type":"application/json"},body:JSON.stringify({userId,nonce,signature}) });
    if (!response.ok) throw Error("服务端拒绝设备登记");
    const {data} = await response.json() as {data: {deviceId:string; bindingId:string; secret:string}};
    if (!/^[a-f0-9-]{36}$/.test(data.bindingId)) throw Error("绑定标识无效");
    const file = path.join(directory, data.bindingId + ".json");
    fs.writeFileSync(file,JSON.stringify({issuer:address,userId,...data}),{flag:"wx",mode:0o600});
    console.log(JSON.stringify({deviceId:data.deviceId, bindingFile:file}));
}

