# AgriDispatch VN

Nền tảng điều phối dịch vụ cơ giới hóa nông nghiệp, trọng tâm ĐBSCL. Sản phẩm kết nối nông hộ, chủ máy, thợ lái và HTX trong quy trình đặt dịch vụ, điều phối và thực hiện công việc.

## Trạng thái sản phẩm

Ứng dụng dùng Node.js 26, Express 5 và PostgreSQL 17. Có hai process: account-service và booking-service; booking-service xác thực tài khoản và phiên qua HTTP tới account-service, không xác minh danh tính ngoài đời. Repo có 35 migration. Giao diện `/v2/` là sản phẩm chính; `/legacy/` giữ giao diện cũ.

Trang công khai hiện có tại [agridispatch.me](https://agridispatch.me). HTTP smoke check ngày 25/12/2026 xác nhận `/ready`, `/landing/` và `/v2/` trả 200; header build SHA là `ef1ed898da52a93ae1793a97c2d604886eb2f342`. Đây không phải kiểm thử nghiệp vụ đã đăng nhập. Build ID do người dùng cung cấp: `local-7c1c34c2892b1e131be651e769f898582c4653463fb2aba3d7acab5dba29c4c5`; giữ riêng, không suy ra từ Git SHA.

Theo hồ sơ bàn giao, bản hiện hành chạy trên MiBox, Cloudflare và Neon; cấu hình từ xa chưa được kiểm toán lại trong đợt dọn này. Azure subscription đã hết hạn; tài liệu IS402 và triển khai Azure là lịch sử, không phải trạng thái hiện tại. Xem [hồ sơ IS402](docs/is402-history.md).

Tài khoản có năm vai trò: `farmer`, `provider`, `operator`, `coop` và `admin`. Dữ liệu seed và giá catalog là synthetic, chỉ dùng thử; telemetry demo cũng là dữ liệu mô phỏng, không phải GPS thực. Nền tảng không giữ hoặc chuyển tiền; ghi nhận chuyển khoản bên ngoài không xác nhận tiền đã nhận. Chưa có xác thực danh tính hoặc chứng chỉ nghề nghiệp.

Repo dùng chung mã nguồn cho IE104 (Web), IE106 (UX/UI) và IS402 (Cloud); báo cáo, slide và minh chứng từng môn tách riêng. Mã nguồn có nội dung do AI hỗ trợ tạo; Git history ghi nhận thay đổi theo commit, không dùng để suy ra tỷ lệ đóng góp cá nhân. Xem [giới hạn gói nguồn](docs/release-export.md).

## Chạy local

Yêu cầu Node.js 26, npm 11 và Docker Compose.

```bash
npm ci
# Tạo .env từ mẫu nếu chưa có; lệnh giữ nguyên file hiện hữu.
test -e .env || cp .env.example .env
# Đặt POSTGRES_PASSWORD và INTERNAL_SERVICE_TOKEN (ngẫu nhiên, tối thiểu 32 ký tự) trong .env.
docker compose --env-file .env -f infra/compose.yaml up --build -d --wait db account app
docker compose --env-file .env -f infra/compose.yaml exec app npm run db:migrate
curl http://127.0.0.1:3000/ready
```

Cấu hình biến môi trường, seed synthetic, chạy service và test tại [hướng dẫn phát triển](docs/development.md). Không dùng credential mẫu cho cloud; không chạy migration tự động khi app khởi động.

## Kiểm tra

```bash
npm run lint
npm test
```

`npm run test:integration` cần PostgreSQL test dùng một lần. `npm run test:btth5` cần Chromium; mặc định dùng Docker để tạo PostgreSQL tạm. Có thể không dùng Docker nếu đặt `TEST_DATABASE_URL` trỏ tới DB test riêng (`*_test` trên loopback). Chi tiết, giới hạn và cách chạy ở [kế hoạch kiểm thử](docs/TEST_PLAN.md).

GitHub Actions chạy kiểm thử và build khi push lên `main` hoặc `cloud/is402-2026-11-24`, và khi mở/cập nhật pull request. Publish image lên ACR trong workflow này chỉ chạy khi người vận hành chọn thủ công `publish_azure=true` trong workflow dispatch trên `main`; mặc định tắt. Cần cấu hình Azure hợp lệ. Workflow GitHub này không deploy ứng dụng. Xem [pipeline](docs/pipelines.md).

## Tài liệu

- [Kiến trúc](docs/architecture.md) · [API](docs/api.md) · [Phát triển](docs/development.md)
- [Cloud và giới hạn triển khai](docs/cloud.md) · [CI/CD](docs/pipelines.md)
- [Dữ liệu synthetic](docs/synthetic-data.md) · [Thumbnail Function](functions/README.md)
- [Hồ sơ IS402 lịch sử](docs/is402-history.md)
