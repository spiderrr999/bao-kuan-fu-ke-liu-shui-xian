// 内置人物图库：用户上传的人物设定图（已去重），点选后复制进项目资产图库。
import c01 from "./assets/characters/c01.jpg";
import c02 from "./assets/characters/c02.jpg";
import c03 from "./assets/characters/c03.jpg";
import c04 from "./assets/characters/c04.jpg";
import c05 from "./assets/characters/c05.jpg";
import c06 from "./assets/characters/c06.jpg";
import c07 from "./assets/characters/c07.jpg";
import c08 from "./assets/characters/c08.jpg";
import c09 from "./assets/characters/c09.jpg";
import c10 from "./assets/characters/c10.jpg";
import c11 from "./assets/characters/c11.jpg";
import c12 from "./assets/characters/c12.jpg";
import c13 from "./assets/characters/c13.jpg";
import c14 from "./assets/characters/c14.jpg";
import c15 from "./assets/characters/c15.jpg";
import c16 from "./assets/characters/c16.jpg";
import c17 from "./assets/characters/c17.jpg";
import c18 from "./assets/characters/c18.jpg";
import c19 from "./assets/characters/c19.jpg";
import c20 from "./assets/characters/c20.jpg";
import c21 from "./assets/characters/c21.jpg";
import c22 from "./assets/characters/c22.jpg";
import c23 from "./assets/characters/c23.jpg";
import c24 from "./assets/characters/c24.jpg";
import c25 from "./assets/characters/c25.jpg";
import c26 from "./assets/characters/c26.jpg";
import c27 from "./assets/characters/c27.jpg";
import c28 from "./assets/characters/c28.jpg";
import c29 from "./assets/characters/c29.jpg";
import c30 from "./assets/characters/c30.jpg";

export interface LibraryCharacter {
  id: string;
  name: string;
  src: string;
}

export const CHARACTER_LIBRARY: LibraryCharacter[] = [
  { id: "c01", name: "老奶奶·蓝碎花围裙", src: c01 },
  { id: "c02", name: "老年女性·驼色毛衣套装", src: c02 },
  { id: "c03", name: "老年女性·米色开衫", src: c03 },
  { id: "c04", name: "中老年女性·酒红开衫围裙", src: c04 },
  { id: "c05", name: "中年女性·深蓝围裙", src: c05 },
  { id: "c06", name: "中年贵妇·墨绿套装", src: c06 },
  { id: "c07", name: "老年男性·黑色唐装", src: c07 },
  { id: "c08", name: "老年男性·黑色西装", src: c08 },
  { id: "c09", name: "老年男性·灰色POLO衫", src: c09 },
  { id: "c10", name: "老年男性·深蓝开衫", src: c10 },
  { id: "c11", name: "老年男性·深蓝夹克", src: c11 },
  { id: "c12", name: "中年女性·米色毛衣", src: c12 },
  { id: "c13", name: "女性·米白毛衣", src: c13 },
  { id: "c14", name: "女性·米色针织开衫", src: c14 },
  { id: "c15", name: "年轻女性·米色毛衣", src: c15 },
  { id: "c16", name: "女性·白色针织裙", src: c16 },
  { id: "c17", name: "女性·酒红套装裙", src: c17 },
  { id: "c18", name: "女性·黑色西装主持人", src: c18 },
  { id: "c19", name: "女性·黑色职业裙装", src: c19 },
  { id: "c20", name: "中年男性·白衬衫领带", src: c20 },
  { id: "c21", name: "中年男性·深灰衬衫", src: c21 },
  { id: "c22", name: "中年男性·深蓝衬衫", src: c22 },
  { id: "c23", name: "中年男性·灰色家居服", src: c23 },
  { id: "c24", name: "青年男性·灰色卫衣", src: c24 },
  { id: "c25", name: "小女孩·灰色卫衣", src: c25 },
  { id: "c26", name: "小男孩·牛仔背带裤", src: c26 },
  { id: "c27", name: "宇航员·白色宇航服", src: c27 },
  { id: "c28", name: "小外星人·银色宇航服", src: c28 },
  { id: "c29", name: "外星长老·黑色长袍", src: c29 },
  { id: "c30", name: "绿叶小精灵", src: c30 },
];
