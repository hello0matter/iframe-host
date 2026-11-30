import QrcodeListClient from "./QrcodeListClient"

export function generateStaticParams() {
  return [{ kind: "wechat" }, { kind: "alipay" }]
}

export default function Page() {
  return <QrcodeListClient />
}
