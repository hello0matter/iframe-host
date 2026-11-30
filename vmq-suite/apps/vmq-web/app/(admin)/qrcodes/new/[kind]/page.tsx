import QrcodeCreateClient from "./QrcodeCreateClient"

export function generateStaticParams() {
  return [{ kind: "wechat" }, { kind: "alipay" }]
}

export default function Page() {
  return <QrcodeCreateClient />
}
