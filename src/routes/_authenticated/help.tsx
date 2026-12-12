import { pageHead } from "@/lib/page-head";
import { createFileRoute, Link } from "@tanstack/react-router";
import { useT } from "@/lib/i18n";
import { PageTitle } from "@/components/Stat";

export const Route = createFileRoute("/_authenticated/help")({
  head: () => pageHead("সাহায্য", "FIROZA ENTERPRISE app help guide for SR and admin."),
  component: Help,
});

type Section = { title: string; to: string; steps: string[] };
const srSections: Section[] = [
  { title: "স্টক নেওয়া", to: "/stock-issue", steps: ["‘স্টক ইস্যু’ পেজে যান।", "মাল নেওয়ার অনুরোধ পাঠান অথবা Admin-এর পাঠানো মাল নিশ্চিত করুন।", "IMEI scan করার সময় লাল সংকেত + vibrate মানে ভুল IMEI, সবুজ মানে ঠিক আছে।", "চালান ছাপিয়ে রাখুন — মালের হিসাবের প্রমাণ।"] },
  { title: "বিক্রি (online/offline)", to: "/sales", steps: ["দোকান বেছে পণ্য যোগ করুন — স্মার্টফোনে IMEI scan, বাটন ফোনে পরিমাণ।", "নগদ টাকা ও ছাড় বসিয়ে বিক্রি সম্পন্ন করুন; invoice WhatsApp/SMS-এ পাঠাতে পারবেন।", "নেট না থাকলে বিক্রি ফোনেই জমা থাকে, নেট এলে নিজে পাঠিয়ে দেয় — একই বিক্রি আবার তুলবেন না।", "বাকির সীমা ছাড়ালে বা বেশি ছাড় দিলে Admin-এর অনুমোদন চাইতে হবে; অনুমোদন এলে তবেই বিক্রি হবে।"] },
  { title: "বাকি আদায়", to: "/retailers", steps: ["‘দোকান’ পেজে দোকানের বাকি দেখুন।", "টাকা পেলে আদায় বসান — নগদ/বিকাশ/নগদ/ব্যাংক যেভাবে পেয়েছেন।", "চেক পেলে ‘চেক’ পেজে তুলুন; চেক clear হলেই আদায় হিসেবে গণনা হবে।", "বাকির বিবরণ WhatsApp-এ দোকানদারকে পাঠাতে পারবেন।"] },
  { title: "ফেরত ও ড্যামেজ", to: "/settlement", steps: ["অবিক্রিত মাল ফেরত ও ড্যামেজ মাল আলাদা করে বসান।", "ড্যামেজ হলে switch চালু করে কারণ লিখুন।", "দিনের শেষে settlement-এ নিজের হিসাব মিলিয়ে নিন।"] },
  { title: "দোকান visit ও উপস্থিতি", to: "/visits", steps: ["সকালে ‘উপস্থিতি’ পেজে check-in করুন।", "দোকানে গিয়ে ‘Visit’ পেজে check-in করুন — ছবি ও দোকানদারের স্বাক্ষর দিলে প্রমাণ থাকে।"] },
  { title: "Warranty", to: "/warranty", steps: ["ক্রেতা ফোন নিয়ে এলে IMEI scan করে দেখুন ওয়ারেন্টি আছে কিনা।", "থাকলে claim তৈরি করুন ও অবস্থা হালনাগাদ রাখুন (ব্র্যান্ডে পাঠানো → মেরামত/বদলি → ফেরত)।"] },
];
const adminSections: Section[] = [
  { title: "অনুমোদন (approval)", to: "/dashboard", steps: ["Dashboard-এর approval inbox-এ স্টক ইস্যু, ছাড়, বাকির সীমা ও SR হস্তান্তরের অনুরোধ আসে।", "যাচাই করে approve/reject করুন — ছাড়ের অনুমোদন শুধু ওই বিক্রির জন্যই একবার চলে।", "উপরের ঘণ্টা (notification) চিহ্নে pending কাজের সংখ্যা দেখা যায়।"] },
  { title: "Commission ও target", to: "/commission", steps: ["Brand/model/product বা SR অনুযায়ী commission rule বসান (শতকরা বা প্রতি পিস)।", "প্রতি SR-এর মাসিক target ও bonus বসান।", "মাস শেষে report দেখে পাওনা পরিশোধ করুন — হিসাব ফেরত বাদ দিয়ে হয়।"] },
  { title: "Backup ও restore", to: "/settings", steps: ["Settings থেকে নিয়মিত backup download করে নিরাপদ জায়গায় রাখুন।", "Restore/reset-এর আগে নতুন safety backup নেওয়া বাধ্যতামূলক — নির্দেশনা মেনে typed confirmation দিন।", "Backup শুধু এই installation-এই restore হয়।"] },
  { title: "Retailer portal link", to: "/retailers", steps: ["দোকানের card খুলে portal link তৈরি করুন ও WhatsApp-এ পাঠান।", "দোকানদার link খুললেই নিজের বাকি দেখতে পাবেন, login লাগবে না।", "Link ফাঁস হলে revoke করে নতুন link দিন — পুরনোটা সঙ্গে সঙ্গে বন্ধ হয়ে যাবে।"] },
  { title: "দাম ও ছাড়ের সীমা", to: "/products", steps: ["Product-এ সর্বনিম্ন বিক্রয়মূল্য (floor price) বসালে তার নিচে SR বিক্রি করতে পারবে না।", "১০%-এর বেশি ছাড়েও আপনার অনুমোদন লাগবে।"] },
  { title: "Excel import", to: "/import", steps: ["‘Import’ পেজ থেকে template download করে দোকান ও ওপেনিং স্টক তুলুন।", "Preview-তে ভুল row লাল দেখাবে — ঠিক করে আবার তুলুন, duplicate নিজে থেকে বাদ যাবে।"] },
];

function Help() {
  const { t } = useT();
  const render = (heading: string, sections: Section[]) => (
    <section className="space-y-3">
      <h2 className="text-lg font-bold">{heading}</h2>
      <div className="grid gap-3 md:grid-cols-2">
        {sections.map((s) => (
          <article key={s.title} className="space-y-2 rounded-xl border bg-card p-4">
            <h3 className="font-semibold"><Link to={s.to} className="text-primary underline-offset-2 hover:underline">{s.title}</Link></h3>
            <ol className="list-decimal space-y-1 pl-5 text-sm text-muted-foreground">
              {s.steps.map((step) => <li key={step}>{step}</li>)}
            </ol>
          </article>
        ))}
      </div>
    </section>
  );
  return (
    <div className="space-y-6">
      <PageTitle>{t("help")}</PageTitle>
      <p className="text-sm text-muted-foreground">{t("helpIntro")}</p>
      {render("SR-দের জন্য", srSections)}
      {render("Admin-এর জন্য", adminSections)}
    </div>
  );
}
