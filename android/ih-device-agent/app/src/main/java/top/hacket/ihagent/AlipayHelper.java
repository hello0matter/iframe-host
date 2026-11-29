package top.hacket.ihagent;

import android.content.Context;
import android.content.Intent;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.net.Uri;
import android.util.Base64;

import com.google.zxing.BinaryBitmap;
import com.google.zxing.MultiFormatReader;
import com.google.zxing.RGBLuminanceSource;
import com.google.zxing.Result;
import com.google.zxing.common.HybridBinarizer;

import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;

import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.Response;

public final class AlipayHelper {
    private AlipayHelper() {}

    public static String resolveQr(String qrContent, String qrImageUrl, OkHttpClient client) {
        String value = qrContent == null ? "" : qrContent.trim();
        if (!value.isEmpty()) return value;
        String imageUrl = qrImageUrl == null ? "" : qrImageUrl.trim();
        if (imageUrl.isEmpty()) return "";
        try {
            if (imageUrl.startsWith("data:image/")) {
                int comma = imageUrl.indexOf(',');
                if (comma < 0) throw new IllegalStateException("内嵌图片格式错误");
                return decodeImageBytes(Base64.decode(imageUrl.substring(comma + 1), Base64.DEFAULT));
            }
            return decodeRemoteImage(imageUrl, client);
        } catch (Exception error) {
            AgentLog.add("二维码图片解码失败: " + error.getMessage());
            return "";
        }
    }

    public static String decodeRemoteImage(String imageUrl, OkHttpClient client) throws Exception {
        Request request = new Request.Builder().url(imageUrl).header("Accept", "image/*").build();
        try (Response response = client.newCall(request).execute()) {
            if (!response.isSuccessful() || response.body() == null) {
                throw new IllegalStateException("HTTP " + response.code());
            }
            return decodeImageBytes(response.body().bytes());
        }
    }

    private static String decodeImageBytes(byte[] bytes) throws Exception {
        Bitmap bitmap = BitmapFactory.decodeByteArray(bytes, 0, bytes.length);
        if (bitmap == null) throw new IllegalStateException("不是有效图片");
        int width = bitmap.getWidth();
        int height = bitmap.getHeight();
        int[] pixels = new int[width * height];
        bitmap.getPixels(pixels, 0, width, 0, 0, width, height);
        bitmap.recycle();
        RGBLuminanceSource source = new RGBLuminanceSource(width, height, pixels);
        BinaryBitmap binary = new BinaryBitmap(new HybridBinarizer(source));
        Result result = new MultiFormatReader().decode(binary);
        return result.getText();
    }

    public static String buildLaunchUri(String qr, String payUrl) {
        String value = qr == null ? "" : qr.trim();
        String pay = payUrl == null ? "" : payUrl.trim();
        if (value.isEmpty()) value = pay;
        if (value.isEmpty()) return "";
        String lower = value.toLowerCase();
        if (lower.startsWith("alipays://")) return value;
        if (lower.startsWith("https://qr.alipay.com/") || lower.startsWith("http://qr.alipay.com/")) {
            return alipayQrUri(value);
        }
        if (lower.startsWith("https://") || lower.startsWith("http://")) {
            return value;
        }
        return alipayQrUri(value);
    }

    private static String alipayQrUri(String value) {
        return "alipays://platformapi/startapp?saId=10000007&qrcode="
                + URLEncoder.encode(value, StandardCharsets.UTF_8);
    }

    public static void launch(Context context, String uri) {
        Intent intent = new Intent(Intent.ACTION_VIEW, Uri.parse(uri));
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        context.startActivity(intent);
    }
}
