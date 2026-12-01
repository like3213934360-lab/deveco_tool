import { common, ConfigurationConstant } from '@kit.AbilityKit';

@Entry
@Component
struct Index {
  @State dark: boolean = false;

  aboutToAppear(): void {
    const context = this.getUIContext().getHostContext() as common.UIAbilityContext;
    this.dark = context.config.colorMode === ConfigurationConstant.ColorMode.COLOR_MODE_DARK;
  }

  @Builder
  header(prefix: string) {
    Row() {
      Text('Title').fontSize(16).letterSpacing(0.3).translate({ y: 0.5 }).fontColor('#000000')
      Text('API').fontSize(16).letterSpacing(0.3).padding({ top: 2 }).fontColor('#000000').width(48).height(20)
        .backgroundColor('#deedff').id(prefix + 'Badge')
    }.width('100%').height(32).justifyContent(FlexAlign.SpaceBetween).id(prefix + 'Header')
  }

  @Builder
  action(key: string) {
    Button('Inspect', { type: ButtonType.Normal }).height(36).padding({ top: 1 }).fontSize(13.3333).fontWeight(FontWeight.Medium)
      .fontColor('#ffffff').backgroundColor('#174575').borderWidth(2)
      .borderColor({ top: '#a8a8a8', left: '#a8a8a8', right: '#545454', bottom: '#545454' })
      .alignSelf(ItemAlign.Stretch).margin({ left: key === 'insetAction' ? 8 : 0, right: key === 'insetAction' ? 8 : 0 }).id(key)
  }

  @Builder
  small(key: string, label: string) {
    Button(label, { type: ButtonType.Normal }).width(64).height(24).padding({ top: 1 }).fontSize(13.3333).fontWeight(FontWeight.Medium)
      .fontColor('#000000').backgroundColor('#efefef').border({ width: 1, radius: 2, color: '#767676' })
      .alignSelf(key === 'fixedAction' ? ItemAlign.End : ItemAlign.Start).id(key)
  }

  build() {
    Column() {
      Column({ space: 8 }) {
        this.header('wide')
        this.action('wideAction')
      }.width('100%').padding(12).backgroundColor(this.dark ? '#26374b' : '#eef2f6').id('wideCard')
      Column({ space: 8 }) {
        this.header('narrow')
        Row({ space: 12 }) {
          Blank().height('100%').layoutWeight(1).backgroundColor('#d7e9f7').id('firstPane')
          Blank().height('100%').layoutWeight(2).backgroundColor('#e9e0f8').id('secondPane')
        }.width('100%').height(48).id('panes')
        this.small('fixedAction', 'More')
        this.small('sizedStretch', 'Fixed')
        this.action('insetAction')
        Grid() {
          GridItem() { Column().width('100%').height(32).backgroundColor('#d7e9f7').id('gridLeft') }
          GridItem() { Column().width('100%').height(32).backgroundColor('#d7e9f7').id('gridRight') }
        }.columnsTemplate('1fr 2fr').columnsGap(12).width('100%').height(32).id('grid')
        Column() {
          Text('First line\n第二行').width('100%').fontSize(14).letterSpacing(0.2).lineHeight(24).height(48).translate({ y: -2 })
            .fontColor(this.dark ? '#ffffff' : '#000000')
        }.width('100%').height(48).margin({ top: 4 })
          .id('note')
      }.width(240).padding(12).backgroundColor(this.dark ? '#26374b' : '#eef2f6').id('narrowCard')
    }.alignItems(HorizontalAlign.Start).width(320).backgroundColor('#ffffff').id('layoutRoot')
  }
}
